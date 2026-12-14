/**
 * Default categorization rules shipped with the server (is_user_defined = 0).
 * User rules (priority 100) always win over keyword defaults (200), which win
 * over merchant-alias defaults (300), which win over wide keywords (350) and
 * plain words in a shop's name (400).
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
const WIDE_KEYWORD_PRIORITY = 350;
const PLAIN_WORD_PRIORITY = 400;

const KEYWORDS: readonly [string, string, string][] = [
  // English, then French (Quebec exports). Accented letters appear as [EÉ] etc., and a pattern never
  // puts \b right after an accented letter (\b is ASCII-only); descriptions are matched case-insensitively.
  ['kw_payroll', '\\bPAYROLL\\b|\\bPAY DEPOSIT\\b|\\bDIRECT DEP|\\bPAIE\\b|\\bD[EÉ]P[OÔ]T DIRECT\\b|\\bSALAIRE\\b|\\S {2,}PAY$', 'Payroll'], // TD prints pay as the employer, padded with spaces, then PAY: "SAMPLE EMPLOYER  PAY" ("APPLE PAY" has one space)
  ['kw_benefits', '\\bCHILD BENEFIT\\b|\\bCCB\\b|\\bGST ?CREDIT\\b|\\bCANADA CARBON\\b|\\bEI BENEFIT\\b|\\bEMPLOYMENT INSURANCE\\b|\\bALLOCATION CANADIENNE POUR ENFANTS\\b|\\bCR[EÉ]DIT (POUR (LA )?)?(TPS|TVH)\\b|\\bASSURANCE[- ]EMPLOI\\b|\\bREMISE CANADIENNE SUR LE CARBONE\\b|\\bALLOCATION FAMILLE\\b|^CANADA +(FPT|CWB|CAI|CGEB)\\b|^CANADA +(PRO|CCR|OAS|CPP|EI|CHILD( BEN\\w*)?)( +(EFT|DEP|DEPOSIT|DIRECT|CREDIT|ELECTRONIC)\\b.*)?$|^GST( +(CANADA|GST))?$|\\bTRILLIUM BENEFIT\\b|\\bWORKERS BENEFIT\\b|\\bOLD AGE SECURITY\\b|\\bDISABILITY BENEFIT\\b|\\bGROCERIES AND ESSENTIALS\\b', 'Benefits'], // the CANADA codes are what banks print for federal deposits (FPT: GST credit and the like; PRO: provincial)
  ['kw_interest', '^INTEREST\\b|\\bINTEREST (PAID|CREDIT|CHARGE)|\\b(RETAIL|CASH|PURCHASE|CREDIT LINE|LINE OF CREDIT|LOC) INTEREST\\b|^INT[EÉ]R[EÊ]TS?\\b|\\bINT[EÉ]R[EÊ]TS? (CR[EÉ]DITEURS?|D[EÉ]BITEURS?|PAY[EÉ]S|GAGN[EÉ]S|SUR)', 'Interest'],
  ['kw_fees', '\\bMONTHLY (ACCOUNT |PLAN )?FEE\\b|\\bSERVICE CHARGE\\b|\\bNSF\\b|\\bOVERDRAFT\\b|\\bANNUAL FEE\\b|\\bO\\.D\\.P\\. FEE\\b|\\bOTHER BANK FEES?\\b|\\bWITHDRAWAL FEES?\\b|\\b(FOREIGN (TRANSACTION|CURRENCY|EXCHANGE)|CASH ADVANCE|OVER-?LIMIT|WIRE( TRANSFER)?|DRAFT|INSTALL?MENT( PLAN)?|STOP PAYMENT|DORMANT ACCOUNT|RETURNED (ITEM|PAYMENT)) FEES?\\b|\\b(ATM|ABM|E-?TFR|E-?TRANSFER)\\b.*\\bFEES?\\b|\\bFRAIS (MENSUELS|ANNUELS|DE SERVICE|BANCAIRES|DE TENUE DE COMPTE|DE TRANSACTION|DU PLAN|DE D[EÉ]COUVERT)|\\bPROVISION INSUFFISANTE\\b', 'Bank Fees'],
  ['kw_cash', '^(?!.*\\b(FEES?|FRAIS|INTEREST|INT[EÉ]R[EÊ]TS?)\\b).*(\\bCASH ADVANCE\\b|\\bAVANCE DE FONDS\\b|\\bATM\\b|\\bABM\\b|\\bCASH WITHDRAWAL\\b|\\bGAB\\b|\\bGUICHET AUTOMATIQUE\\b|\\bRETRAIT (AU GUICHET|D.ARGENT|EN ESP[EÈ]CES))', 'Cash Withdrawal'],
  ['kw_card_payment', '\\b(VISA|MASTERCARD|MC|AMEX) PAYMENT\\b|\\bPAYMENT - THANK YOU\\b|\\bPAYMENT THANK YOU\\b|\\bPAYMENT RECEIVED\\b|\\bTFR-TO C/C\\b|\\bAMEX BILL PYMT\\b|\\bCIBC CPD\\b|\\bPAIEMENT (VISA|MASTERCARD|MC|AMEX|CARTE DE CR[EÉ]DIT)\\b|\\bPAIEMENT -? ?MERCI\\b|\\bPAIEMENT RE[CÇ]U\\b', 'Credit Card Payment'],
  ['kw_transfer', '\\bTFR-(TO|FR)\\b|(^|[^-\\w])TRANSFER (TO|FROM)\\b|\\bONLINE TRANSFER\\b|\\bVIREMENT (ENTRE COMPTES|EN LIGNE|[AÀ] |DE |DU |AU |VERS )|\\bTRANSFERT (ENTRE COMPTES|[AÀ] |DE |DU |AU )', 'Transfers'],
  ['kw_registered', '\\bMUTUAL FUNDS?\\b|\\bTD (EASY ?TRADE|WATERHOUSE|DIRECT INVESTING)\\b|\\b(RRSP|TFSA|RESP|FHSA) (CONTRIB|DEPOSIT)|\\bCOTISATION (AU |[AÀ] )?(REER|CELI|REEE|CELIAPP)\\b|\\b(REER|CELI|REEE|CELIAPP) (COTIS|D[EÉ]P[OÔ]T)', 'Investments'],
  ['kw_mortgage', '\\bMORTGAGE\\b|\\bMTG\\b|\\bHYPOTH[EÉ]', 'Mortgage/Rent'],
  ['kw_property_tax', '\\bPROPERTY TAX\\b|\\bPROP TAX\\b|\\bTAXES? MUNICIPALES?\\b|\\bTAXES? FONCI[EÈ]RES?\\b|\\bIMP[OÔ]TS? FONCIERS?\\b', 'Property Tax'],
  // Payments to (and refunds from) CRA and Revenu Québec: instalments, balances owing. Not "GOVERNMENT OF
  // CANADA", which also pays benefits.
  ['kw_income_tax', '^CANADA +RIT\\b|\\bCRA (TAX|PAYMENT|INSTAL)|\\bPAY TO:? CRA\\b|(^|\\b(CANADA|CRA|INCOME) )TAX REFUND\\b|\\bREMBOURSEMENT D.IMP[OÔ]TS?\\b|\\bCANADA REVENUE AGENCY\\b|\\bRECEIVER GENERAL\\b|\\bREVENU QU[EÉ]BEC\\b|\\bTAX INSTAL?LMENT|\\bACOMPTES? PROVISIONNELS?\\b', 'Income Tax'],
  // Stations and franchises print the owner or street first ("MAIN ST ESSO", "SAM'S NO FRILLS"), which the alias table, matching from the start, misses.
  ['kw_fuel', '\\bESSO\\b|\\bPETRO[- ]?CANADA\\b|\\bULTRAMAR\\b', 'Fuel'],
  ['kw_groceries', '\\bNO ?FRILLS\\b|\\bYOUR INDEPENDENT GROCER\\b|\\bVALU-?MART\\b', 'Groceries'],
  // Card rewards paid as a credit: a rebate, not income (and not a refund of one purchase).
  ['kw_rewards', '\\bREWARDS? REDEMPTION\\b|\\bCASH ?BACK (REWARDS?|CREDIT|REDEMPTION)\\b', 'Refunds'],
  // Lines of a deduction or credit (list_potential_deductions): unrecognized, the total there is silently too low.
  ['kw_childcare', '^(?!.*\\b(DOG|DOGGY|DOGGIE|PET|PUPPY|CAT)\\b).*(\\bDAY ?CARE\\b|\\bCHILD ?CARE\\b|\\bGARDERIE\\b|\\bMONTESSORI\\b|\\bPRE-?SCHOOL\\b|\\bNURSERY SCHOOL\\b|\\b(BEFORE|AFTER)[- ]SCHOOL (CARE|PROGRAM)|\\bBABYSIT|\\bSERVICE DE GARDE\\b)', 'Childcare'],
  ['kw_donations', '^(?!.*\\b(THRIFT|STORE|BLOOD)\\b).*(\\bDONATIONS?\\b|\\bCANADA ?HELPS\\b|\\bUNICEF\\b|\\bRED CROSS\\b|\\bUNITED WAY\\b|\\bCENTRAIDE\\b|\\bSALVATION ARMY\\b|\\bWORLD VISION\\b|\\bPLAN (INTERNATIONAL )?CANADA\\b|\\bDOCTORS WITHOUT BORDERS\\b|\\bM[EÉ]DECINS SANS FRONTI[EÈ]RES\\b|\\bCANCER SOCIETY\\b|\\bHEART (AND|&) STROKE\\b|\\bSICK ?KIDS FOUNDATION\\b|\\bHOSPITAL FOUNDATION\\b|\\bFOOD BANK\\b)', 'Donations'],
  ['kw_tuition', '\\bTUITION\\b|\\bFRAIS DE SCOLARIT|\\bUNIVERSITY\\b(?!.*\\bPARKING\\b).*\\bFEES\\b', 'Tuition'],
  ['kw_union_dues', '\\b(UNION|PROFESSIONAL) DUES\\b|\\bCOTISATIONS? SYNDICALES?\\b', 'Union Dues'],
  ['kw_moving', '\\bU-?HAUL\\b|\\bMOVERS\\b|\\bMOVING (CO|COMPANY|SERVICES?|(AND|&) STORAGE)\\b|\\bD[EÉ]M[EÉ]NAGE(MENT|UR)', 'Moving'],
  ['kw_condo_fees', '\\bCONDO(MINIUM)? (FEES?|CORP\\w*)\\b|\\bSTRATA (FEES?|CORP\\w*|PLAN)\\b|\\bFRAIS DE (CONDO|COPROPRI)', 'Condo Fees'],
  // A vet's "ANIMAL HOSPITAL" is not a medical expense; the id sorts before every Health rule.
  ['kw_animal', '^(?!.*( PAY| PAYROLL)$).*(\\bVETERINAR|\\bV[EÉ]T[EÉ]RINAIRE|\\bVET (CLINIC|HOSPITAL)\\b|\\b(ANIMAL|PET|CAT|DOG) (HOSPITAL|CLINIC|DENTAL|PHARMACY|MEDICAL)\\b)', 'Pets'],
  // What a benefits insurer pays back belongs against what was spent: CRA counts medical expenses less reimbursements.
  ['kw_claims', '\\b(SUN ?LIFE|MANULIFE|CANADA LIFE|GREEN ?SHIELD|BLUE ?CROSS|GREAT[- ]WEST LIFE|GWL|EQUITABLE LIFE)\\b.*\\bCLAIMS?\\b|\\b(HEALTH|HLTH|DENTAL|DENT|DRUG)\\b.*\\bCLAIMS?\\b', 'Health'],
  // Health (sensitive: the merchant is withheld). A miss shows the merchant, so these lean wide;
  // French forms included. A pattern never ends with \\b after an accented letter (\\b is ASCII-only).
  ['kw_pharmacy', '\\bPHARMAC(Y|IE|IST)\\b|\\bDRUG ?(STORE|MART)\\b|\\bAPOTHECARY\\b', 'Pharmacy'],
  ['kw_dental', '\\bDENT(AL|IST|ISTS|ISTRY|ISTE|ISTES|AIRE|ISTERIE|URES?)\\b|\\bORTHODONT|\\bPERIODONT|\\bENDODONT|\\bDENTUROLOG', 'Dental'],
  ['kw_vision', '\\bOPTOM[EÉ]TR|\\bOPTICIAN|\\bOPTICAL\\b|\\bOPTIQUE\\b|\\bOPHT?HALM|\\bEYE ?(CARE|WEAR|DOCTORS?|CLINIC|EXAM)\\b|\\bLUNETTERIE|\\bCONTACT LENS', 'Vision'],
  ['kw_practitioners', '\\bPHYSIO|\\bCHIROPRA|\\bMASSAGE THERAP|\\bRMT\\b|\\bMASSOTH[EÉ]RAP|\\bPSYCHOLOG|\\bPSYCHOTH[EÉ]RAP|\\bPSYCHIATR|\\bCOUNSELL?ING\\b|\\bNATUROPATH|\\bOSTEOPATH|\\bACUPUNCT|\\bPODIATR|\\bCHIROPOD|\\bAUDIOLOG|\\bKIN[EÉ]SIOLOG|\\bERGOTH[EÉ]RAP|\\b(SPEECH|OCCUPATIONAL) THERAP|\\bMEDICAL (CLINIC|CENT(RE|ER)|LAB)|\\bWALK-?IN CLINIC\\b|\\bCLINIQUE M[EÉ]DICALE\\b|\\bH[OÔ]PITAL\\b|\\bHOSPITAL\\b|\\bLIFELABS\\b|\\bDYNACARE\\b', 'Practitioners'],
];

const INSURANCE = '(\\bINSURANCE\\b|\\bINS\\b(?! MARKET)|\\bASSURANCES?\\b)'; // INS MARKET is a convenience store chain
/**
 * Words that also occur in lines the rules above know better ("MORTGAGE LOAN", "DENTAL INSURANCE"),
 * so they are tried after them. Among these the order is by rule id: home and auto before general insurance.
 */
const WIDE_KEYWORDS: readonly [string, string, string][] = [
  ['wide_insurance_auto', `^(?!.*\\b(HOME|HABITATION)\\b).*(\\b(AUTO|CAR|VEHICLE|MOTOR)\\b.*${INSURANCE}|${INSURANCE}.*\\bAUTO(MOBILE)?\\b)`, 'Auto Insurance'],
  ['wide_insurance_home', `^(?!.*\\b(AUTO|AUTOMOBILE|CAR)\\b).*(\\b(HOME|HOUSE|PROPERTY|TENANTS?|CONDO)\\b.*${INSURANCE}|${INSURANCE}.*\\b(HABITATION|LOCATAIRES?)\\b)`, 'Home Insurance'],
  ['wide_insurance_other', `${INSURANCE}|\\bBELAIR ?DIRECT\\b|\\bWAWANESA\\b|\\bALLSTATE\\b`, 'Insurance'],
  // Not a car, a tool or a hall for a day, nor rent a tenant sends the user.
  ['wide_rent', '^(?!.*(\\bRENT[- ]?A\\b|\\b(CAR|AUTO|TRUCK|TOOLS?|EQUIPMENT|STORAGE|DEPOSIT|D[EÉ]P[OÔ]T|E-?TFR|E-?TRANSFER|VIREMENT)\\b)).*\\b(RENT|LOYER)\\b', 'Mortgage/Rent'],
  ['wide_utilities', '\\bHYDRO\\b|\\bUTILIT(Y|IES)\\b|\\bNATURAL GAS\\b|\\bELECTRICITY\\b|\\b[EÉ]LECTRICIT', 'Utilities'],
  // Money lent to the user is not a payment, nor is a lender's other business.
  ['wide_loan', '^(?!.*\\b(ADVANCE|PROCEEDS|DEPOSIT|D[EÉ]P[OÔ]T|AVANCE)\\b).*(\\bLN PYMT\\b|\\bLOAN (PAYMENT|PYMT|PMT|PAY)\\b|\\bLOAN$|\\bAUTO FINANCE\\b|\\b(CAR|AUTO|PERSONAL|STUDENT|VEHICLE|SPL) +LOAN\\b|\\bNSLSC\\b|\\b(PAIEMENT|REMB\\w*)( DE| DU)? PR[EÊ]T\\b|\\bPR[EÊ]T (AUTO|PERSONNEL|[EÉ]TUDIANT)\\b)', 'Loan Payment'],
];

/**
 * Words that say what a shop sells, for the many independent shops no alias list can hold. Only words with one
 * plain meaning: a word that is also a surname, a place or another trade stays out, since a wrong category is
 * harder to notice than a missing one. Tried last, so a known merchant or a health word always wins.
 */
const PLAIN_WORDS: readonly [string, string, string][] = [
  ['word_dining', 'RESTAURANTS?|RESTO|GRILL|BBQ|FOOD COURT|STREET FOOD|JUICE BAR|PIZZA|PIZZERIA|SHAWARMA|SHAWERMA|KABOBS?|KEBABS?|KABABS?|KEBOBS?|DONER|BURGERS?|SUSHI|RAMEN|TACOS?|TAQUERIA|NOODLES?|BISTRO|STEAKHOUSE|FISH (&|AND) CHIPS|TANDOORI|BIRYANI|CAFETERIA|ROTISSERIE|CR[EÊ]PERIE|CASSE-CRO[UÛ]TE|DONUTS?|DOUGHNUTS?|ICE CREAM|GELATO|DAIRY BAR|FUNNEL CAKES?', 'Dining'],
  ['word_coffee', 'COFFEE|ESPRESSO|TIM HORTONS', 'Coffee'],
  ['word_groceries', 'SUPERMARKET|SUPERMARCH[EÉ]|GROCER|GROCERS|GROCERY|GROCERIES|[EÉ]PICERIE|BOUCHERIE|FRUITERIE|HALAL MEATS?|FOOD MARKET|MEAT (SHOP|MARKET)|FARMERS.? MARKET', 'Groceries'],
  ['word_auto', 'CAR ?WASH|LAVE-?AUTO|OIL CHANGE|AUTO (REPAIRS?|SERVICE|GLASS|BODY)|AUTOBODY', 'Auto Maintenance'],
  ['word_parking', 'PARKING|PARKADE|STATIONNEMENT', 'Parking'],
  ['word_fitness', 'GYM|FITNESS|YOGA|PILATES|CROSSFIT|MARTIAL ARTS', 'Fitness'],
  ['word_personal_care', 'BARBERS?|BARBERSHOP|HAIRCUTS?|HAIRDRESS(ER|ING)|HAIR (SALON|STUDIO|DESIGN|CUTS?)|NAILS? (SALON|BAR|SPA|STUDIO)|BEAUTY (SALON|BAR|STUDIO)|DAY SPA|COIFFURE', 'Personal Care'],
  ['word_pets', 'PETS|PET (STORE|SHOP|SUPPL(Y|IES)|FOODS?|GROOMING|BOARDING|SITTING)|PETSMART|PET ?VALU|DOG (GROOM(ING|ERS?)|WALK(ING|ERS?)|DAYCARE|BOARDING)|DOGGY DAYCARE|ANIMALERIE', 'Pets'],
  ['word_entertainment', 'CINEMAS?|CIN[EÉ]MA|MOVIE THEAT(RE|ER)|BOWLING|AMUSEMENT PARK|MUSEUM|MUS[EÉ]E|AQUARIUM|GO[- ]?KARTS?|GO KARTING|MINI ?(GOLF|PUTT)|TRAMPOLINE|CONSERVATION AREA|PROVINCIAL PARK', 'Entertainment'],
];
/** Pay, a deposit or a transfer that happens to name such a business ("JOES PIZZA PAY") is not a purchase there. */
const NOT_A_PURCHASE = '(^|[^A-Z])(PAY|PAYROLL|PAIE|SALARY|SALAIRE|DEPOSIT|D[EÉ]PÔT|DÉPOT|DEPOT (DIRECT|DE|PAR)|E-?TFR|E-?TRANSFER|VIREMENT|TFR|RENT|LOYER|LOAN|LN)([^A-Z]|$)';
const plainWords = (words: string): string => `^(?!.*${NOT_A_PURCHASE}).*(^|[^A-ZÀ-ÿ])(${words})([^A-ZÀ-ÿ]|$)`;

export const DEFAULT_RULES: readonly DefaultRule[] = [
  ...KEYWORDS.map(([id, pattern, category]) => ({
    rule_id: `d_${id}`,
    match_type: 'description_regex' as const,
    pattern,
    category,
    priority: KEYWORD_PRIORITY,
  })),
  ...WIDE_KEYWORDS.map(([id, pattern, category]) => ({
    rule_id: `d_${id}`,
    match_type: 'description_regex' as const,
    pattern,
    category,
    priority: WIDE_KEYWORD_PRIORITY,
  })),
  ...PLAIN_WORDS.map(([id, words, category]) => ({
    rule_id: `d_${id}`,
    match_type: 'description_regex' as const,
    pattern: plainWords(words),
    category,
    priority: PLAIN_WORD_PRIORITY,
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
