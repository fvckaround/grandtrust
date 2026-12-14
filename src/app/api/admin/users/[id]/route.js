import { NextResponse } from 'next/server';
import mongoose from 'mongoose';
import { withAdminAuth } from '@/lib/withAdminAuth';
import User from '@/models/User';
import Account from '@/models/Account';
import Card from '@/models/Card';
import Loan from '@/models/Loan';
import Transaction from '@/models/Transaction';
import { sendDepositApprovedEmail, sendAccountStatusEmail, sendKycStatusEmail, sendLimitUpdatedEmail } from '@/lib/email';

export const maxDuration = 30;

async function getHandler(req, { params }) {
  try {
    const { id } = await params;
    const user = await User.findById(id).select('-password -pin -twoFactorSecret');
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });
    const accounts = await Account.find({ user: id, status: { $ne: 'closed' } });
    return NextResponse.json({ user, accounts });
  } catch (err) {
    console.error('[ADMIN/USERS/GET]', err);
    return NextResponse.json({ error: 'Failed to fetch user' }, { status: 500 });
  }
}

async function patchHandler(req, { params }) {
  try {
    const { id } = await params;
    const body = await req.json();
    const {
      action, creditAmount, accountId, reason, limitAmount,
      adjustType, adjustAmount, transactionDate, description, bankReference,
    } = body;

    const user = await User.findById(id);
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    if (action === 'approve_kyc') {
      user.kycStatus = 'verified';
      if (user.kycDocuments.length > 0) {
        user.kycDocuments[user.kycDocuments.length - 1].reviewedAt = new Date();
      }
      await user.save();

      try {
        await sendKycStatusEmail({
          to: user.email,
          name: `${user.firstName} ${user.lastName}`,
          status: 'verified',
        });
      } catch (err) {
        console.error('[KYC_APPROVED_EMAIL]', err);
      }

      return NextResponse.json({ message: 'KYC approved' });
    }

    if (action === 'reject_kyc') {
      user.kycStatus = 'rejected';
      if (user.kycDocuments.length > 0) {
        const lastDoc = user.kycDocuments[user.kycDocuments.length - 1];
        lastDoc.reviewedAt = new Date();
        lastDoc.rejectionReason = reason || '';
      }
      await user.save();

      try {
        await sendKycStatusEmail({
          to: user.email,
          name: `${user.firstName} ${user.lastName}`,
          status: 'rejected',
          reason,
        });
      } catch (err) {
        console.error('[KYC_REJECTED_EMAIL]', err);
      }

      return NextResponse.json({ message: 'KYC rejected' });
    }

    if (action === 'suspend') {
      user.isSuspended = true;
      await user.save();

      const accounts = await Account.find({ user: id, status: { $ne: 'closed' } });
      for (const acct of accounts) {
        try {
          await sendAccountStatusEmail({
            to: user.email,
            name: `${user.firstName} ${user.lastName}`,
            status: 'frozen',
            accountNumber: acct.accountNumber,
          });
        } catch (err) {
          console.error('[ACCOUNT_FROZEN_EMAIL]', err);
        }
      }

      return NextResponse.json({ message: 'User suspended' });
    }

    if (action === 'activate') {
      user.isSuspended = false;
      user.isActive    = true;
      await user.save();

      const accounts = await Account.find({ user: id, status: { $ne: 'closed' } });
      for (const acct of accounts) {
        try {
          await sendAccountStatusEmail({
            to: user.email,
            name: `${user.firstName} ${user.lastName}`,
            status: 'unfrozen',
            accountNumber: acct.accountNumber,
          });
        } catch (err) {
          console.error('[ACCOUNT_UNFROZEN_EMAIL]', err);
        }
      }

      return NextResponse.json({ message: 'User activated' });
    }

    if (action === 'credit') {
      const amount = parseFloat(creditAmount);
      if (!amount || amount <= 0) {
        return NextResponse.json({ error: 'Amount must be greater than zero' }, { status: 400 });
      }
      if (!accountId) {
        return NextResponse.json({ error: 'Account is required' }, { status: 400 });
      }

      const account = await Account.findOne({ _id: accountId, user: id });
      if (!account) {
        return NextResponse.json({ error: 'Account not found for this user' }, { status: 404 });
      }

      const before = account.balance;
      account.balance          += amount;
      account.availableBalance += amount;
      account.ledgerBalance    += amount;
      await account.save();

      await Transaction.create({
        type:            'deposit',
        direction:       'credit',
        amount,
        currency:        account.currency,
        receiverAccount: account._id,
        receiverUser:    user._id,
        balanceBefore:   before,
        balanceAfter:    account.balance,
        narration:       'Admin credit',
        status:          'completed',
        channel:         'system',
      });

      try {
        await sendDepositApprovedEmail({
          to: user.email,
          name: `${user.firstName} ${user.lastName}`,
          amount,
          currency: account.currency,
          newBalance: account.balance,
        });
      } catch (err) {
        console.error('[DEPOSIT_APPROVED_EMAIL]', err);
      }

      return NextResponse.json({
        message:    `${fmt(amount)} credited to ${account.accountNumber}`,
        newBalance: account.balance,
      });
    }

    if (action === 'adjust_balance') {
      if (!['credit', 'debit'].includes(adjustType)) {
        return NextResponse.json({ error: 'Choose credit or debit' }, { status: 400 });
      }
      const isDebit = adjustType === 'debit';

      const amount = Math.round(parseFloat(adjustAmount) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0) {
        return NextResponse.json({ error: 'Amount must be greater than zero' }, { status: 400 });
      }
      if (!accountId) {
        return NextResponse.json({ error: 'Account is required' }, { status: 400 });
      }

      const effectiveDate = new Date(transactionDate);
      if (!transactionDate || isNaN(effectiveDate.getTime())) {
        return NextResponse.json({ error: 'Enter a valid transaction date' }, { status: 400 });
      }
      if (effectiveDate.getTime() > Date.now() + 5 * 60 * 1000) {
        return NextResponse.json({ error: 'Transaction date cannot be in the future' }, { status: 400 });
      }

      const narrationText = String(description || '').trim().slice(0, 200);
      const refText       = String(bankReference || '').trim().slice(0, 100);

      const account = await Account.findOne({ _id: accountId, user: id });
      if (!account) {
        return NextResponse.json({ error: 'Account not found for this user' }, { status: 404 });
      }
      if (account.status === 'closed') {
        return NextResponse.json({ error: 'This account is closed' }, { status: 400 });
      }

      if (isDebit && (account.balance < amount || account.availableBalance < amount)) {
        return NextResponse.json(
          { error: `Insufficient balance. Available: ${fmt(Math.min(account.balance, account.availableBalance))}` },
          { status: 422 }
        );
      }

      const round2 = n => Math.round(n * 100) / 100;
      const delta  = isDebit ? -amount : amount;

      const dbSession = await mongoose.startSession();
      try {
        dbSession.startTransaction();

        const before = account.balance;
        account.balance          = round2(account.balance + delta);
        account.availableBalance = round2(account.availableBalance + delta);
        account.ledgerBalance    = round2(account.ledgerBalance + delta);
        await account.save({ session: dbSession });

        const [txn] = await Transaction.create([{
          type:          isDebit ? 'withdrawal' : 'deposit',
          direction:     adjustType,
          amount,
          currency:      account.currency,
          balanceBefore: before,
          balanceAfter:  account.balance,
          narration:     narrationText || (isDebit ? 'Withdrawal' : 'Deposit'),
          status:        'completed',
          channel:       'system',
          createdAt:     effectiveDate,
          metadata: {
            manual:        true,
            enteredBy:     'admin',
            enteredAt:     new Date(),
            effectiveDate,
            source:        'offline',
            bankReference: refText || undefined,
          },
          ...(isDebit
            ? { senderAccount: account._id, senderUser: user._id }
            : { receiverAccount: account._id, receiverUser: user._id }),
        }], { session: dbSession });

        await dbSession.commitTransaction();

        return NextResponse.json({
          message:    `${fmt(amount)} ${isDebit ? 'debited from' : 'credited to'} ${account.accountNumber}`,
          reference:  txn.reference,
          newBalance: account.balance,
        });
      } catch (err) {
        await dbSession.abortTransaction();
        throw err;
      } finally {
        dbSession.endSession();
      }
    }

    if (action === 'update_limit') {
      const newLimit = parseFloat(limitAmount);
      if (!newLimit || newLimit <= 0) {
        return NextResponse.json({ error: 'Enter a valid limit greater than $0' }, { status: 400 });
      }
      if (!accountId) {
        return NextResponse.json({ error: 'Account is required' }, { status: 400 });
      }

      const account = await Account.findOne({ _id: accountId, user: id });
      if (!account) {
        return NextResponse.json({ error: 'Account not found for this user' }, { status: 404 });
      }

      account.dailyTransferLimit = newLimit;
      await account.save();

      try {
        await sendLimitUpdatedEmail({
          to: user.email,
          name: `${user.firstName} ${user.lastName}`,
          accountNumber: account.accountNumber,
          newLimit,
          currency: account.currency,
        });
      } catch (err) {
        console.error('[LIMIT_UPDATED_EMAIL]', err);
      }

      return NextResponse.json({
        message: `Daily limit for ${account.accountNumber} updated to ${fmt(newLimit)}`,
        newLimit,
      });
    }

    return NextResponse.json({ error: 'Unknown action' }, { status: 400 });
  } catch (err) {
    console.error('[ADMIN/USERS/PATCH]', err);
    return NextResponse.json({ error: 'Action failed. Please try again.' }, { status: 500 });
  }
}

async function deleteHandler(req, { params }) {
  try {
    const { id } = await params;

    const user = await User.findById(id);
    if (!user) return NextResponse.json({ error: 'User not found' }, { status: 404 });

    const accounts = await Account.find({ user: id });
    const accountIds = accounts.map((a) => a._id);

    await Transaction.deleteMany({
      $and: [
        { $or: [{ senderUser: id }, { senderUser: null }] },
        { $or: [{ receiverUser: id }, { receiverUser: null }] },
        { $or: [{ senderAccount: { $in: accountIds } }, { senderAccount: null }] },
        { $or: [{ receiverAccount: { $in: accountIds } }, { receiverAccount: null }] },
      ],
    });

    await Transaction.updateMany(
      { senderUser: id },
      { $set: { senderUser: null, senderAccount: null } }
    );
    await Transaction.updateMany(
      { receiverUser: id },
      { $set: { receiverUser: null, receiverAccount: null } }
    );

    await Promise.all([
      Card.deleteMany({ user: id }),
      Account.deleteMany({ user: id }),
      Loan.deleteMany({ user: id }),
    ]);

    await User.findByIdAndDelete(id);

    return NextResponse.json({ message: 'User and all associated data permanently deleted' });
  } catch (err) {
    console.error('[ADMIN/USERS/DELETE]', err);
    return NextResponse.json({ error: 'Failed to delete user. Please try again.' }, { status: 500 });
  }
}

function fmt(n) {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

export const GET    = withAdminAuth(getHandler);
export const PATCH  = withAdminAuth(patchHandler);
export const DELETE = withAdminAuth(deleteHandler);