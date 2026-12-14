/**
 * Default two-level category tree (doc 03 "Default category set").
 *
 * `cra_line` is deliberately not set here. CRA line numbers come from the
 * verified rules data in Phase 3 (doc 05), not from memory.
 */

export interface CategoryDef {
  name: string;
  parent: string | null;
  isDiscretionary: boolean;
  isTransfer: boolean;
  /** Health subtree by default; the user's settings override (doc 06 §2.1). */
  isSensitive: boolean;
}

interface Group {
  parent: string;
  leaves: ReadonlyArray<string | { name: string; discretionary?: boolean; transfer?: boolean; sensitive?: boolean }>;
  /** Default for this group's leaves. */
  discretionary: boolean;
  sensitive?: boolean;
}

const GROUPS: readonly Group[] = [
  {
    parent: 'Housing',
    discretionary: false,
    leaves: ['Mortgage/Rent', 'Property Tax', 'Utilities', 'Home Insurance', 'Condo Fees', 'Maintenance', 'Moving'],
  },
  {
    parent: 'Food',
    discretionary: true,
    leaves: [{ name: 'Groceries', discretionary: false }, 'Dining', 'Coffee', 'Delivery'],
  },
  {
    parent: 'Transport',
    discretionary: false,
    leaves: ['Fuel', 'Auto Insurance', 'Transit', 'Parking', 'Auto Maintenance'],
  },
  {
    parent: 'Children',
    discretionary: false,
    leaves: ['Childcare', { name: 'Activities', discretionary: true }, 'Tuition', 'Clothing (kids)'],
  },
  {
    parent: 'Health',
    discretionary: false,
    sensitive: true,
    leaves: ['Pharmacy', 'Dental', 'Vision', 'Practitioners'],
  },
  { parent: 'Work', discretionary: false, leaves: ['Union Dues', 'Home Office'] },
  {
    parent: 'Financial',
    discretionary: false,
    leaves: [
      'Interest',
      'Bank Fees',
      'Income Tax',
      'Insurance', // life, travel, or a policy whose line does not say home or auto
      'Loan Payment', // car, personal, student; a mortgage is Mortgage/Rent
      { name: 'Transfers', transfer: true },
      { name: 'Credit Card Payment', transfer: true },
      { name: 'Investments', transfer: true },
    ],
  },
  {
    parent: 'Discretionary',
    discretionary: true,
    leaves: ['Shopping', 'Subscriptions', 'Entertainment', 'Travel', 'Gifts', 'Fitness', 'Personal Care', 'Pets'],
  },
  { parent: 'Giving', discretionary: true, leaves: ['Donations'] },
  { parent: 'Income', discretionary: false, leaves: ['Payroll', 'Benefits', 'Refunds', 'Other Income'] },
  { parent: 'Other', discretionary: false, leaves: ['Uncategorized', 'Cash Withdrawal'] },
];

export const DEFAULT_CATEGORIES: readonly CategoryDef[] = GROUPS.flatMap((g) => [
  { name: g.parent, parent: null, isDiscretionary: g.discretionary, isTransfer: false, isSensitive: g.sensitive ?? false },
  ...g.leaves.map((leaf): CategoryDef => {
    const l = typeof leaf === 'string' ? { name: leaf } : leaf;
    return {
      name: l.name,
      parent: g.parent,
      isDiscretionary: l.discretionary ?? g.discretionary,
      isTransfer: l.transfer ?? false,
      isSensitive: l.sensitive ?? g.sensitive ?? false,
    };
  }),
]);
