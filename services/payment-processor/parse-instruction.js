const validator = require('@app-core/validator');
const { throwAppError, ERROR_CODE } = require('@app-core/errors');
const { appLogger } = require('@app-core/logger');
const { PaymentMessages } = require('@app/messages');

const SUPPORTED_CURRENCIES = ['NGN', 'USD', 'GBP', 'GHS'];
const ACCOUNT_ID_REGEX = /^[a-zA-Z0-9-.@]+$/; // This will be used for validation, not parsing.

const PAYMENT_ERROR_CODES = {
  INVALID_AMOUNT: 'AM01',
  CURRENCY_MISMATCH: 'CU01',
  UNSUPPORTED_CURRENCY: 'CU02',
  INSUFFICIENT_FUNDS: 'AC01',
  SAME_ACCOUNT_ERROR: 'AC02',
  ACCOUNT_NOT_FOUND: 'AC03',
  INVALID_ACCOUNT_ID: 'SY03',
  INVALID_DATE_FORMAT: 'SY03',
  MALFORMED_INSTRUCTION: 'SY03',
  MISSING_KEYWORD: 'SY03',
  INVALID_KEYWORD_ORDER: 'SY03',
};

const spec = `root {
  accounts[] {
    id string
    balance number
    currency string
  }
  instruction string
}`;

const parsedSpec = validator.parse(spec);

async function parseInstruction(serviceData, options = {}) {
  let response;

  const data = validator.validate(serviceData, parsedSpec);

  try {
    const instruction = data.instruction.trim();
    const accounts = data.accounts;

    const parsed = parseInstructionString(instruction);

    if (!parsed) {
      throwAppError(PaymentMessages.MALFORMED_INSTRUCTION, PAYMENT_ERROR_CODES.MALFORMED_INSTRUCTION);
    }

    const { type, amount, currency, debitAccount, creditAccount, executeBy } = parsed;

    // Validate amount
    if (isNaN(amount) || amount <= 0) {
      throwAppError(PaymentMessages.INVALID_AMOUNT, PAYMENT_ERROR_CODES.INVALID_AMOUNT);
    }

    // Validate currency
    if (!SUPPORTED_CURRENCIES.includes(currency.toUpperCase())) {
      throwAppError(PaymentMessages.UNSUPPORTED_CURRENCY, PAYMENT_ERROR_CODES.UNSUPPORTED_CURRENCY);
    }

    // Validate account IDs
    if (!ACCOUNT_ID_REGEX.test(debitAccount) || !ACCOUNT_ID_REGEX.test(creditAccount)) {
      throwAppError(PaymentMessages.INVALID_ACCOUNT_ID, PAYMENT_ERROR_CODES.INVALID_ACCOUNT_ID);
    }

    // Find accounts
    const debitAcc = accounts.find(acc => acc.id === debitAccount);
    const creditAcc = accounts.find(acc => acc.id === creditAccount);

    if (!debitAcc || (creditAccount && !creditAcc)) {
      throwAppError(PaymentMessages.ACCOUNT_NOT_FOUND, PAYMENT_ERROR_CODES.ACCOUNT_NOT_FOUND);
    }

    // Validate same account only if both debit and credit accounts are present
    if (debitAcc && creditAcc && debitAcc.id === creditAcc.id) {
      throwAppError(PaymentMessages.SAME_ACCOUNT_ERROR, PAYMENT_ERROR_CODES.SAME_ACCOUNT_ERROR);
    }

    // Validate currency mismatch
    if (debitAcc.currency.toUpperCase() !== currency.toUpperCase() || (creditAcc && creditAcc.currency.toUpperCase() !== currency.toUpperCase())) {
      throwAppError(PaymentMessages.CURRENCY_MISMATCH, PAYMENT_ERROR_CODES.CURRENCY_MISMATCH);
    }

    // Validate sufficient funds
    if (debitAcc.balance < amount) {
      throwAppError(PaymentMessages.INSUFFICIENT_FUNDS, PAYMENT_ERROR_CODES.INSUFFICIENT_FUNDS);
    }

    let status = 'successful';
    let statusCode = 'AP00';
    let statusReason = PaymentMessages.TRANSACTION_SUCCESSFUL;

    let updatedAccounts = accounts.map(acc => ({ ...acc })); // Deep copy

    if (executeBy) {
      const today = new Date();
      today.setUTCHours(0, 0, 0, 0);
      const executionDate = new Date(executeBy);
      executionDate.setUTCHours(0, 0, 0, 0);

      if (executionDate > today) {
        status = 'pending';
        statusCode = 'AP02';
        statusReason = PaymentMessages.TRANSACTION_PENDING;
      } else if (executionDate.toString() === 'Invalid Date') {
        throwAppError(PaymentMessages.INVALID_DATE_FORMAT, PAYMENT_ERROR_CODES.INVALID_DATE_FORMAT);
      }
    }

    if (status === 'successful') {
      updatedAccounts = updatedAccounts.map(acc => {
        if (acc.id === debitAccount) {
          return { ...acc, balance_before: acc.balance, balance: acc.balance - amount };
        }
        if (creditAccount && acc.id === creditAccount) {
          return { ...acc, balance_before: acc.balance, balance: acc.balance + amount };
        }
        return { ...acc, balance_before: acc.balance };
      });
    } else {
      updatedAccounts = updatedAccounts.map(acc => ({ ...acc, balance_before: acc.balance }));
    }

    response = {
      type: type.toUpperCase(),
      amount: amount,
      currency: currency.toUpperCase(),
      debit_account: debitAccount,
      credit_account: creditAccount,
      execute_by: executeBy,
      status: status,
      status_reason: statusReason,
      status_code: statusCode,
      accounts: updatedAccounts,
    };

  } catch (error) {
    appLogger.errorX(error, 'parse-instruction-error');
    response = {
      type: null,
      amount: null,
      currency: null,
      debit_account: null,
      credit_account: null,
      execute_by: null,
      status: 'failed',
      status_reason: error.message,
      status_code: error.errorCode || 'SY03',
      accounts: data.accounts.map(acc => ({ ...acc, balance_before: acc.balance })),
    };
  }

  return response;
}

function parseInstructionString(instruction) {
  const tokens = instruction.split(/\s+/).filter(token => token !== '');

  let type = null;
  let amount = null;
  let currency = null;
  let debitAccount = null;
  let creditAccount = null;
  let executeBy = null;

  if (tokens.length === 0) return null;

  if (tokens[0].toLowerCase() === 'debit') {
    type = 'DEBIT';
    // Support both short (5 tokens: DEBIT [amt] [curr] FROM [acc]) and long (11+ tokens) formats
    if (tokens.length < 5) return null; 

    if (tokens[1].includes('.')) {
      throwAppError(PaymentMessages.INVALID_AMOUNT, PAYMENT_ERROR_CODES.INVALID_AMOUNT);
    }
    amount = parseInt(tokens[1], 10);
    currency = tokens[2];

    // Handle short format (no credit account)
    if (tokens.length === 5 && tokens[3].toLowerCase() === 'from') {
      debitAccount = tokens[4];
      creditAccount = null;
      if (tokens.length > 5 && tokens[5].toLowerCase() === 'on') {
        executeBy = tokens[6];
      }
      return { type, amount, currency, debitAccount, creditAccount, executeBy };
    }

    // Handle long format (with credit account and ACCOUNT keywords)
    if (tokens.length >= 11) {
      if (tokens[3].toLowerCase() !== 'from' || tokens[4].toLowerCase() !== 'account') return null;
      debitAccount = tokens[5];

      if (tokens[6].toLowerCase() !== 'for' || tokens[7].toLowerCase() !== 'credit' || tokens[8].toLowerCase() !== 'to' || tokens[9].toLowerCase() !== 'account') return null;
      creditAccount = tokens[10];

      if (tokens.length > 11 && tokens[11].toLowerCase() === 'on') {
        executeBy = tokens[12];
      }
      return { type, amount, currency, debitAccount, creditAccount, executeBy };
    }

    return null;
  }

  // CREDIT format: CREDIT [amount] [currency] TO ACCOUNT [account_id] FOR DEBIT FROM ACCOUNT [account_id] [ON [date]]
  if (tokens[0].toLowerCase() === 'credit') {
    type = 'CREDIT';
    if (tokens.length < 11) return null; // Minimum tokens for CREDIT without ON

    amount = parseInt(tokens[1], 10);
    currency = tokens[2];

    if (tokens[3].toLowerCase() !== 'to' || tokens[4].toLowerCase() !== 'account') return null;
    creditAccount = tokens[5];

    if (tokens[6].toLowerCase() !== 'for' || tokens[7].toLowerCase() !== 'debit' || tokens[8].toLowerCase() !== 'from' || tokens[9].toLowerCase() !== 'account') return null;
    debitAccount = tokens[10];

    if (tokens.length > 11 && tokens[11].toLowerCase() === 'on') {
      executeBy = tokens[12];
    }
    return { type, amount, currency, debitAccount, creditAccount, executeBy };
  }

  return null; // Instruction not recognized
}

module.exports = parseInstruction;