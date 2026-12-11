/**
 * Default categorization rules shipped with the server (is_user_defined = 0).
 * User rules (priority 100) always win over keyword defaults (200), which win
 * over merchant-alias defaults (300).
 *
 * Rule ids are stable so a later version can update or retire a default
 * without touching user rules.
 */
import { ALIASES } from './merchants.js';

export interface DefaultRule {
  rule_id: string;
  match_type: 'merchant_exact' | 'merchant_contains' | 'description_regex';
  pattern: string;
  category: string;
  priority: number;
}

export const USER_RULE_PRIORITY = 100;
const KEYWORD_PRIORITY = 200;
const ALIAS_PRIORITY = 300;

const KEYWORDS: readonly [string, string, string][] = [
  ['kw_payroll', '\\bPAYROLL\\b|\\bPAY DEPOSIT\\b|\\bDIRECT DEP', 'Payroll'],
  ['kw_benefits', '\\bCHILD BENEFIT\\b|\\bCCB\\b|\\bGST ?CREDIT\\b|\\bCANADA CARBON\\b|\\bEI BENEFIT\\b', 'Benefits'],
  ['kw_interest', '^INTEREST\\b|\\bINTEREST (PAID|CREDIT|CHARGE)', 'Interest'],
  ['kw_fees', '\\bMONTHLY (ACCOUNT |PLAN )?FEE\\b|\\bSERVICE CHARGE\\b|\\bNSF\\b|\\bOVERDRAFT\\b|\\bANNUAL FEE\\b', 'Bank Fees'],
  ['kw_cash', '\\bATM\\b|\\bABM\\b|\\bCASH WITHDRAWAL\\b', 'Cash Withdrawal'],
  ['kw_card_payment', '\\b(VISA|MASTERCARD|MC|AMEX) PAYMENT\\b|\\bPAYMENT - THANK YOU\\b|\\bPAYMENT THANK YOU\\b|\\bPAYMENT RECEIVED\\b', 'Credit Card Payment'],
  ['kw_transfer', '\\bTFR-(TO|FR)\\b|\\bTRANSFER (TO|FROM)\\b|\\bONLINE TRANSFER\\b', 'Transfers'],
  ['kw_registered', '\\b(RRSP|TFSA|RESP|FHSA) (CONTRIB|DEPOSIT)', 'Investments'],
  ['kw_mortgage', '\\bMORTGAGE\\b|\\bMTG\\b', 'Mortgage/Rent'],
  ['kw_property_tax', '\\bPROPERTY TAX\\b|\\bPROP TAX\\b', 'Property Tax'],
  // Health (sensitive: the merchant is withheld). A miss shows the merchant, so these lean wide;
  // French forms included. A pattern never ends with \\b after an accented letter (\\b is ASCII-only).
  ['kw_pharmacy', '\\bPHARMAC(Y|IE|IST)\\b|\\bDRUG ?(STORE|MART)\\b|\\bAPOTHECARY\\b', 'Pharmacy'],
  ['kw_dental', '\\bDENT(AL|IST|ISTS|ISTRY|ISTE|ISTES|AIRE|ISTERIE|URES?)\\b|\\bORTHODONT|\\bPERIODONT|\\bENDODONT|\\bDENTUROLOG', 'Dental'],
  ['kw_vision', '\\bOPTOM[EÉ]TR|\\bOPTICIAN|\\bOPTICAL\\b|\\bOPTIQUE\\b|\\bOPHT?HALM|\\bEYE ?(CARE|WEAR|DOCTORS?|CLINIC|EXAM)\\b|\\bLUNETTERIE|\\bCONTACT LENS', 'Vision'],
  ['kw_practitioners', '\\bPHYSIO|\\bCHIROPRA|\\bMASSAGE THERAP|\\bRMT\\b|\\bMASSOTH[EÉ]RAP|\\bPSYCHOLOG|\\bPSYCHOTH[EÉ]RAP|\\bPSYCHIATR|\\bCOUNSELL?ING\\b|\\bNATUROPATH|\\bOSTEOPATH|\\bACUPUNCT|\\bPODIATR|\\bCHIROPOD|\\bAUDIOLOG|\\bKIN[EÉ]SIOLOG|\\bERGOTH[EÉ]RAP|\\b(SPEECH|OCCUPATIONAL) THERAP|\\bMEDICAL (CLINIC|CENT(RE|ER)|LAB)|\\bWALK-?IN CLINIC\\b|\\bCLINIQUE M[EÉ]DICALE\\b|\\bH[OÔ]PITAL\\b|\\bHOSPITAL\\b|\\bLIFELABS\\b|\\bDYNACARE\\b', 'Practitioners'],
];

export const DEFAULT_RULES: readonly DefaultRule[] = [
  ...KEYWORDS.map(([id, pattern, category]) => ({
    rule_id: `d_${id}`,
    match_type: 'description_regex' as const,
    pattern,
    category,
    priority: KEYWORD_PRIORITY,
  })),
  // One rule per distinct alias merchant that carries a category.
  ...[...new Map(ALIASES.filter((a) => a.category).map((a) => [a.merchant, a.category ?? ''])).entries()].map(([merchant, category]) => ({
    rule_id: `d_alias_${merchant.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`,
    match_type: 'merchant_exact' as const,
    pattern: merchant,
    category,
    priority: ALIAS_PRIORITY,
  })),
];
