import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { withAuth } from '@/lib/withAuth';
import Account from '@/models/Account';
import Transaction from '@/models/Transaction';
import User from '@/models/User';
import { getTransactionCost } from '@/lib/fees';
import { sendTransferPendingEmail, sendTransferSentEmail, sendTransferOtpEmail } from '@/lib/email';

export const maxDuration = 30;

const OTP_TTL_MS = 10 * 60 * 1000;
const OTP_RESEND_COOLDOWN_MS = 30 * 1000;
const OTP_MAX_ATTEMPTS = 5;

// Ties a code to one specific transfer, so a code issued for one transfer
// cannot be used to approve a different amount or recipient.
function otpFingerprint({ fromAccountId, toAccountNumber, amount, transferType }) {
  const raw = [
    String(fromAccountId),
    String(toAccountNumber),
    Number(amount).toFixed(2),
    transferType || 'internal',
  ].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex'); // 64 chars
}

// Returns a NextResponse when the request must stop here (code sent, or code
// rejected). Returns null only when a valid code was supplied and consumed.
async function requireTransferOtp({ req, otp, fingerprint, amount, currency, recipientName }) {
  const user = await User.findById(req.user._id).select(
    '+transferOtpCode +transferOtpExpiresAt +transferOtpAttempts +transferOtpSentAt'
  );
  if (!user) {
    return NextResponse.json({ error: 'User not found' }, { status: 404 });
  }

  // Step 1: no code supplied -> generate and email one
  if (!otp) {
    if (user.transferOtpSentAt) {
      const elapsed = Date.now() - user.transferOtpSentAt.getTime();
      if (elapsed < OTP_RESEND_COOLDOWN_MS) {
        const wait = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return NextResponse.json(
          { error: `Please wait ${wait}s before requesting another code` },
          { status: 429 }
        );
      }
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    // bcrypt only reads the first 72 bytes: 6 + 1 + 64 = 71, so nothing is cut off
    const hash = await bcrypt.hash(`${code}:${fingerprint}`, 10);

    await User.updateOne(
      { _id: user._id },
      {
        $set: {
          transferOtpCode: hash,
          transferOtpExpiresAt: new Date(Date.now() + OTP_TTL_MS),
          transferOtpAttempts: 0,
          transferOtpSentAt: new Date(),
        },
      }
    );

    const sent = await sendTransferOtpEmail({
      to: user.email,
      name: `${user.firstName} ${user.lastName}`,
      otp: code,
      amount,
      currency,
      recipientName,
    });
    if (!sent?.success) {
      await User.updateOne(
        { _id: user._id },
        { $unset: { transferOtpCode: '', transferOtpExpiresAt: '', transferOtpSentAt: '' } }
      );
      return NextResponse.json(
        { error: 'Could not send verification code. Please try again.' },
        { status: 500 }
      );
    }

    return NextResponse.json({
      otpRequired: true,
      message: 'Verification code sent to your email',
      expiresInSeconds: OTP_TTL_MS / 1000,
      resendInSeconds: OTP_RESEND_COOLDOWN_MS / 1000,
    });
  }

  // Step 2: code supplied -> verify it
  const otpStr = String(otp).trim();
  if (!/^\d{6}$/.test(otpStr)) {
    return NextResponse.json({ error: 'Enter the 6-digit code' }, { status: 400 });
  }

  if (!user.transferOtpCode || !user.transferOtpExpiresAt || user.transferOtpExpiresAt < new Date()) {
    return NextResponse.json({ error: 'Code expired. Please request a new one.' }, { status: 400 });
  }

  if ((user.transferOtpAttempts || 0) >= OTP_MAX_ATTEMPTS) {
    await User.updateOne(
      { _id: user._id },
      { $unset: { transferOtpCode: '', transferOtpExpiresAt: '' } }
    );
    return NextResponse.json(
      { error: 'Too many incorrect attempts. Please request a new code.' },
      { status: 429 }
    );
  }

  const valid = await bcrypt.compare(`${otpStr}:${fingerprint}`, user.transferOtpCode);
  if (!valid) {
    await User.updateOne({ _id: user._id }, { $inc: { transferOtpAttempts: 1 } });
    const left = OTP_MAX_ATTEMPTS - ((user.transferOtpAttempts || 0) + 1);
    return NextResponse.json(
      { error: left > 0 ? `Invalid code. ${left} attempt${left === 1 ? '' : 's'} left.` : 'Invalid code. Please request a new one.' },
      { status: 400 }
    );
  }

  // Consume the code atomically so it can only ever approve one transfer
  const consumed = await User.updateOne(
    { _id: user._id, transferOtpCode: user.transferOtpCode },
    {
      $unset: { transferOtpCode: '', transferOtpExpiresAt: '', transferOtpSentAt: '' },
      $set: { transferOtpAttempts: 0 },
    }
  );
  if (!consumed.modifiedCount) {
    return NextResponse.json({ error: 'This code has already been used.' }, { status: 400 });
  }

  return null;
}

async function handler(req) {
  try {
    const body = await req.json();
    const { fromAccountId, toAccountNumber, amount, narration, transferType, externalDetails, otp } = body;

    if (!fromAccountId || !toAccountNumber || !amount) {
      return NextResponse.json({ error: 'fromAccountId, toAccountNumber, and amount are required' }, { status: 400 });
    }

    const parsedAmount = parseFloat(amount);
    if (isNaN(parsedAmount) || parsedAmount < 1) {
      return NextResponse.json({ error: 'Amount must be at least $1' }, { status: 400 });
    }

    const fingerprint = otpFingerprint({ fromAccountId, toAccountNumber, amount: parsedAmount, transferType });

    const senderAccount = await Account.findOne({ _id: fromAccountId, user: req.user._id, status: 'active' });
    if (!senderAccount) {
      return NextResponse.json({ error: 'Sender account not found or inactive' }, { status: 404 });
    }

    // External bank transfer — no GTB receiver account
    if (transferType === 'external') {
      const { fee, tax } = getTransactionCost(parsedAmount);
      const totalDebit = parsedAmount + fee + tax;

      if (senderAccount.availableBalance < totalDebit) {
        return NextResponse.json({ error: `Insufficient funds. You need $${totalDebit.toLocaleString()} (including $${fee.toFixed(2)} fee)` }, { status: 422 });
      }
      if (parsedAmount > senderAccount.dailyTransferLimit) {
        return NextResponse.json({ error: `Amount exceeds your daily transfer limit of $${senderAccount.dailyTransferLimit.toLocaleString()}` }, { status: 422 });
      }

      // OTP required before anything is created
      const gate = await requireTransferOtp({
        req,
        otp,
        fingerprint,
        amount: parsedAmount,
        currency: senderAccount.currency,
        recipientName: externalDetails?.accountName || 'External Account',
      });
      if (gate) return gate;

      const debitTxn = await Transaction.create({
        type:          'transfer',
        direction:     'debit',
        amount:        parsedAmount,
        fee, tax,
        currency:      senderAccount.currency,
        senderAccount: senderAccount._id,
        senderUser:    req.user._id,
        balanceBefore: senderAccount.balance,
        balanceAfter:  senderAccount.balance,
        narration:     narration || `Wire transfer to ${externalDetails?.accountName || 'external account'}`,
        status:        'pending',
        channel:       'web',
        metadata:      { transferType: 'external', externalDetails, toAccountNumber },
      });

      try {
        await sendTransferPendingEmail({
          to: req.user.email,
          name: `${req.user.firstName} ${req.user.lastName}`,
          amount: parsedAmount,
          currency: senderAccount.currency,
          recipientName: externalDetails?.accountName || 'External Account',
          reference: debitTxn.reference,
        });
      } catch (err) {
        console.error('[TRANSFER_PENDING_EMAIL]', err);
      }

      return NextResponse.json({
        message:   'External wire transfer submitted and awaiting admin approval',
        reference: debitTxn.reference,
        amount:    parsedAmount,
        fee, tax,
        recipient: {
          accountNumber: toAccountNumber,
          name: externalDetails?.accountName || 'External Account',
        },
        status: 'pending',
      });
    }

    if (senderAccount.accountNumber === toAccountNumber) {
      return NextResponse.json({ error: 'Cannot transfer to the same account' }, { status: 400 });
    }

    const receiverAccount = await Account.findOne({ accountNumber: toAccountNumber, status: 'active' })
      .populate('user', 'firstName lastName email');
    if (!receiverAccount) {
      return NextResponse.json({ error: 'Destination account not found or inactive' }, { status: 404 });
    }

    // For own-account transfers, no fee
    const isOwnAccount = String(receiverAccount.user._id) === String(req.user._id);
    const { fee, tax } = isOwnAccount ? { fee: 0, tax: 0 } : getTransactionCost(parsedAmount);
    const totalDebit = parsedAmount + fee + tax;

    if (senderAccount.availableBalance < totalDebit) {
      return NextResponse.json(
        { error: `Insufficient funds. You need $${totalDebit.toLocaleString()} (including $${fee.toFixed(2)} fee)` },
        { status: 422 }
      );
    }

    if (parsedAmount > senderAccount.dailyTransferLimit) {
      return NextResponse.json(
        { error: `Amount exceeds your daily transfer limit of $${senderAccount.dailyTransferLimit.toLocaleString()}` },
        { status: 422 }
      );
    }

    // OTP required before anything is created or moved
    const gate = await requireTransferOtp({
      req,
      otp,
      fingerprint,
      amount: parsedAmount,
      currency: senderAccount.currency,
      recipientName: isOwnAccount
        ? `Your ${receiverAccount.accountType} account`
        : `${receiverAccount.user.firstName} ${receiverAccount.user.lastName}`,
    });
    if (gate) return gate;

    // Own-account transfers complete instantly; all others require admin approval
    const requiresApproval = !isOwnAccount;

    if (requiresApproval) {
      const debitTxn = await Transaction.create({
        type:            'transfer',
        direction:       'debit',
        amount:          parsedAmount,
        fee,
        tax,
        currency:        senderAccount.currency,
        senderAccount:   senderAccount._id,
        senderUser:      req.user._id,
        receiverAccount: receiverAccount._id,
        receiverUser:    receiverAccount.user._id,
        balanceBefore:   senderAccount.balance,
        balanceAfter:    senderAccount.balance,
        narration:       narration || `Transfer to ${receiverAccount.accountNumber}`,
        status:          'pending',
        channel:         'web',
        metadata:        { transferType: transferType || 'internal' },
      });

      await Transaction.create({
        type:            'transfer',
        direction:       'credit',
        amount:          parsedAmount,
        fee:             0,
        tax:             0,
        currency:        receiverAccount.currency,
        senderAccount:   senderAccount._id,
        senderUser:      req.user._id,
        receiverAccount: receiverAccount._id,
        receiverUser:    receiverAccount.user._id,
        balanceBefore:   receiverAccount.balance,
        balanceAfter:    receiverAccount.balance,
        reference:       `${debitTxn.reference}C`,
        narration:       narration || `Transfer from ${req.user.firstName} ${req.user.lastName}`,
        status:          'pending',
        channel:         'web',
      });

      try {
        await sendTransferPendingEmail({
          to: req.user.email,
          name: `${req.user.firstName} ${req.user.lastName}`,
          amount: parsedAmount,
          currency: senderAccount.currency,
          recipientName: `${receiverAccount.user.firstName} ${receiverAccount.user.lastName}`,
          reference: debitTxn.reference,
        });
      } catch (err) {
        console.error('[TRANSFER_PENDING_EMAIL]', err);
      }

      return NextResponse.json({
        message:   'Transfer submitted and awaiting admin approval',
        reference: debitTxn.reference,
        amount:    parsedAmount,
        fee,
        tax,
        recipient: {
          accountNumber: receiverAccount.accountNumber,
          name:          `${receiverAccount.user.firstName} ${receiverAccount.user.lastName}`,
        },
        status: 'pending',
      });
    }

    // Own-account transfer — execute immediately with atomic session
    const dbSession = await mongoose.startSession();
    dbSession.startTransaction();
    try {
      const senderBefore   = senderAccount.balance;
      const receiverBefore = receiverAccount.balance;

      senderAccount.balance          -= totalDebit;
      senderAccount.availableBalance -= totalDebit;
      senderAccount.ledgerBalance    -= totalDebit;
      await senderAccount.save({ session: dbSession });

      receiverAccount.balance          += parsedAmount;
      receiverAccount.availableBalance += parsedAmount;
      receiverAccount.ledgerBalance    += parsedAmount;
      await receiverAccount.save({ session: dbSession });

      const debitTxn = new Transaction({
        type:            'transfer',
        direction:       'debit',
        amount:          parsedAmount,
        fee,
        tax,
        currency:        senderAccount.currency,
        senderAccount:   senderAccount._id,
        senderUser:      req.user._id,
        receiverAccount: receiverAccount._id,
        receiverUser:    receiverAccount.user._id,
        balanceBefore:   senderBefore,
        balanceAfter:    senderAccount.balance,
        narration:       narration || `Transfer to ${receiverAccount.accountNumber}`,
        status:          'completed',
        channel:         'web',
        metadata:        { transferType: 'own' },
      });

      await debitTxn.save({ session: dbSession });

      await Transaction.create([{
        type:            'transfer',
        direction:       'credit',
        amount:          parsedAmount,
        fee:             0,
        tax:             0,
        currency:        receiverAccount.currency,
        senderAccount:   senderAccount._id,
        senderUser:      req.user._id,
        receiverAccount: receiverAccount._id,
        receiverUser:    receiverAccount.user._id,
        balanceBefore:   receiverBefore,
        balanceAfter:    receiverAccount.balance,
        reference:       `${debitTxn.reference}C`,
        narration:       narration || `Transfer from ${req.user.firstName} ${req.user.lastName}`,
        status:          'completed',
        channel:         'web',
      }], { session: dbSession });

      await dbSession.commitTransaction();

      try {
        await sendTransferSentEmail({
          to: req.user.email,
          name: `${req.user.firstName} ${req.user.lastName}`,
          amount: parsedAmount,
          currency: senderAccount.currency,
          recipientName: `Your ${receiverAccount.accountType} account`,
          accountNumber: senderAccount.accountNumber,
          newBalance: senderAccount.balance,
        });
      } catch (err) {
        console.error('[TRANSFER_SENT_EMAIL]', err);
      }

      return NextResponse.json({
        message:    'Transfer completed successfully',
        reference:  debitTxn.reference,
        amount:     parsedAmount,
        fee,
        tax,
        recipient: {
          accountNumber: receiverAccount.accountNumber,
          name:          `${receiverAccount.user.firstName} ${receiverAccount.user.lastName}`,
        },
        newBalance: senderAccount.balance,
        status:     'completed',
      });
    } catch (err) {
      await dbSession.abortTransaction();
      throw err;
    } finally {
      dbSession.endSession();
    }
  } catch (err) {
    console.error('[TRANSFER]', err);
    return NextResponse.json({ error: 'Transfer failed. Please try again.' }, { status: 500 });
  }
}

export const POST = withAuth(handler);