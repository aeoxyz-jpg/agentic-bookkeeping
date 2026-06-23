// Named format profiles. Each profile renders the SAME truth differently; the
// ground-truth is unchanged across profiles of the same {industry, seed}.
// `mapping` is the canonical->raw column mapping a correct agent would produce
// for this profile's rendered headers; the skill end-to-end test consumes it.

export const FORMAT_PROFILES = {
  default: {
    business_checking: {
      headers: ['Posting Date', 'Description', 'Amount', 'Balance'],
      dateFmt: 'usSlash', amountFmt: 'dollarThousands', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'business_checking', directionRule: 'sign',
        columnMap: { date: 'Posting Date', amount: 'Amount', payee: 'Description' } },
    },
    savings: {
      headers: ['Date', 'Description', 'Amount'],
      dateFmt: 'iso', amountFmt: 'plain', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'savings', directionRule: 'all_inflow',
        columnMap: { date: 'Date', amount: 'Amount', payee: 'Description' } },
    },
    business_credit_card: {
      headers: ['Transaction Date', 'Posting Date', 'Description', 'Amount', 'Category'],
      dateFmt: 'longMonth', amountFmt: 'dollarThousands', amountMode: 'single', postDate: true, quoting: 'normal',
      mapping: { accountLabel: 'business_credit_card', directionRule: 'sign',
        columnMap: { date: 'Transaction Date', post_date: 'Posting Date', amount: 'Amount', payee: 'Description', category: 'Category' } },
    },
    personal_credit_card: {
      headers: ['Date', 'Payee', 'Charge', 'Credit'],
      dateFmt: 'shortSlash', amountFmt: 'plain', amountMode: 'dual', postDate: false, quoting: 'force',
      mapping: { accountLabel: 'personal_credit_card', directionRule: { dual_columns: { debitCol: 'Charge', creditCol: 'Credit' } },
        columnMap: { date: 'Date', payee: 'Payee' } },
    },
  },

  'stress-a': {
    business_checking: {
      headers: ['Date', 'Memo', 'Amount', 'Balance'],
      dateFmt: 'iso', amountFmt: 'dollarThousands', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'business_checking', directionRule: 'sign',
        columnMap: { date: 'Date', amount: 'Amount', payee: 'Memo' } },
    },
    savings: {
      headers: ['Date', 'Description', 'Amount'],
      dateFmt: 'iso', amountFmt: 'plain', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'savings', directionRule: 'all_inflow',
        columnMap: { date: 'Date', amount: 'Amount', payee: 'Description' } },
    },
    business_credit_card: {
      headers: ['Date', 'Description', 'Amount', 'Category'],
      dateFmt: 'iso', amountFmt: 'parenNegative', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'business_credit_card', directionRule: 'sign',
        columnMap: { date: 'Date', amount: 'Amount', payee: 'Description', category: 'Category' } },
    },
    personal_credit_card: {
      headers: ['Date', 'Payee', 'Charge', 'Credit'],
      dateFmt: 'shortSlash', amountFmt: 'plain', amountMode: 'dual', postDate: false, quoting: 'force',
      mapping: { accountLabel: 'personal_credit_card', directionRule: { dual_columns: { debitCol: 'Charge', creditCol: 'Credit' } },
        columnMap: { date: 'Date', payee: 'Payee' } },
    },
  },

  'stress-b': {
    business_checking: {
      headers: ['Posting Date', 'Description', 'Amount', 'Balance'],
      dateFmt: 'longMonth', amountFmt: 'dollarThousands', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'business_checking', directionRule: 'sign',
        columnMap: { date: 'Posting Date', amount: 'Amount', payee: 'Description' } },
    },
    savings: {
      headers: ['Date', 'Description', 'Amount'],
      dateFmt: 'usSlash', amountFmt: 'plain', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'savings', directionRule: 'all_inflow',
        columnMap: { date: 'Date', amount: 'Amount', payee: 'Description' } },
    },
    business_credit_card: {
      headers: ['Transaction Date', 'Posting Date', 'Description', 'Amount', 'Category'],
      dateFmt: 'longMonth', amountFmt: 'dollarThousands', amountMode: 'single', postDate: true, quoting: 'normal',
      mapping: { accountLabel: 'business_credit_card', directionRule: 'sign',
        columnMap: { date: 'Transaction Date', post_date: 'Posting Date', amount: 'Amount', payee: 'Description', category: 'Category' } },
    },
    personal_credit_card: {
      headers: ['Date', 'Payee', 'Amount'],
      dateFmt: 'shortSlash', amountFmt: 'signedPlain', amountMode: 'single', postDate: false, quoting: 'normal',
      mapping: { accountLabel: 'personal_credit_card', directionRule: 'sign',
        columnMap: { date: 'Date', amount: 'Amount', payee: 'Payee' } },
    },
  },
};
