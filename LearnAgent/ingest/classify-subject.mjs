// Assigns one of the app's subjects to a free-text problem.
// The AMC datasets carry no topic labels, so this is a keyword heuristic: each
// rule adds its weight to a subject when the pattern matches the problem text.
// Weights: 5 = defining term, 3 = strong, 1 = weak (tie-breaker only).
// Expect roughly 4 out of 5 labels to be right; edit the rules to correct a pattern you keep seeing.
const G = "Geometry", P = "Prealgebra", C = "Counting & Probability", N = "Number Theory", A = "Algebra";

const RULES = [
  // --- Counting & Probability
  [C, 5, /\bprobability\b|\bat random\b|\bexpected value\b|\bindependent (?:events|trials|flips|rolls)/],
  [C, 4, /\bhow many (?:different |distinct |possible |such |ordered |unordered |non-empty |nonempty )*(?:ways|arrangements|committees|groups|groupings|subsets?|selections|sequences|strings|orders?ings|lists|path|routes?|triples?|pairs of (?:integers|positive))\b|\bhow many (?:different |distinct )?\w+s (?:are|can) (?:be )?(?:formed|chosen|selected|made|arranged|drawn)/],
  [C, 3, /\bcommittees?\b|\bsubsets?\b|\barrang(?:e|ement|ing)\b|\bpermutations?\b|\bways\b|\bselections?\b|\bseating\b|\b_dice\b|\bcoins?\b|\bdeck of\b|\bwithout replacement\b|\bchoose\b|\bchoos(?:e|es|en|ing)\b|\brandomly\b|\bselected\b|\bhandshake|\bgroup of \d|\bfactorials?\b|\b\d+!/],

  // --- Number Theory
  [N, 5, /\bremainders?\b|\bdivisib\w+|\bdivides\b|\bdivisors?\b|\bgcd\b|\blcm\b|\bgreatest common|\bleast common|\bprime\b|\bmodulo\b|\bmod \d|\bunits digit\b|\blast digit\b|\bperfect (?:square|cube)s?\b|\bbase \d|\bbinary\b/],
  [N, 3, /\bdigits?\b|\bfactors?\b|\bhow many (?:positive |two-digit|three-digit|n-digit)?(?:integers|numbers|whole numbers)\b|\bsum of (?:the )?digits|\bpositive divisors/],
  [N, 1, /\bpositive integers?\b|\bconsecutive\b|\bdivided by\b|\bquotient\b|\bevenly\b|\bintegers?\b/],

  // --- Geometry
  [G, 5, /\\triangle\b|\\angle\b|\\overline|\\circ\b|\btriangle|\bcircles?\b|\bspheres?\b|\bcylinders?\b|\bcones?\b|\bcubes?\b|\bpolygons?\b|\b(?:penta|hexa|hepta|octa|nona|deca|dodeca|\d+)-?gons?\b|\bsquares?\b|\brectangles?\b|\bquadrilateral|\bparallelogram|\btrapezoid|\brhombus\b|\bchords?\b|\btangent|\bsecant|\binscribed\b|\bcircumscribed\b|\bcongruent\b|\bsimilar\b|\bvertices\b|\bmidpoints?\b|\bdiagonals?\b|\bperimeter\b|\bvolumes?\b|\bradius\b|\bradii\b|\bdiameter\b|\bcircumference\b|\bdegrees\b|\bsectors?\b|\barcs?\b|\bpyramid|\bangles?\b|\bregular (?:polygon|hexagon|pentagon|octagon|\d+-gon|\d+-gons)/],
  [G, 3, /\barea of\b|\bareas?\b|\bregions?\b|\bisosceles|\bscalene|\bacute\b|\bobtuse\b|\bright angles?\b|\bbisect|\bapex\b|\bboxes\b|\bprisms?\b|\bequilateral/],
  [G, 2, /\\pi\b|\brotat|\breflect|\bparallel\b|\bperpendicular\b|\bside lengths?\b|\bsurface area|\blengths?\b/],

  // --- Algebra (school algebra through precalculus)
  [A, 6, /\\log\b|\blog_\{|\blog_\d|\bsin\b|\bcos\b|\btan\b|\\theta|\bcomplex\b|\bi\^\{?\d|\bpolynomials?\b|\bconjugate\b|\bquadratic|\b(?:roots?|zeros?) of\b|\barithmetic (?:sequence|progression)|\bgeometric (?:sequence|progression)|\bgeometric series|\binfinite series|\bgeometric means?\b|\bdiscriminant|\basymptote|\bparabola|\bellipse\b|\bhyperbola|\bvectors?\b|\bmatrices\b|\bmatrix\b/],
  [A, 3, /\bf\(x\)|\bfunctions?\b|\bsequences?\b|\bseries\b|\bdomains?\b|\branges?\b|\bslopes?\b|\bintercepts?\b|\bequations?\b|\binequality|\bintervals?\b|\bcoordinates?\b|\bexponents?\b|\bsums?\b|\bseries\b|\bminimum (?:value|possible)|\bmaximum (?:value|possible)|\bminimum of\b|\bmaximum of\b|\bin terms of\b|\bvalues? of\b|\bx-intercept|\by-intercept/],
  [A, 2, /\\sqrt|\^|\\sum|\bfloor\b|\bceiling\b|\babsolute value|\bsolve|\bevaluate|\bsimplif|\bsystems?\b|\blinear\b|\bintersects?\b|\bsymmetric\b|\bconstant\b|\bparameters?\b|\bvariables?\b|\breal numbers?\b|\bsquare roots?\b|\b(?:least|greatest|largest|smallest|maximum|minimum) possible\b/],
  [A, 1, /\$[a-z]\$|\$[a-z]=|[a-z]=\d|=/],

  // --- Prealgebra (arithmetic, percents, ratios, everyday word problems)
  [P, 4, /\\%|\bpercent|\bpercentages?\b|\baverages?\b|\baveraged\b|\bmeans?\b(?! that)|\bmedians?\b|\binterest\b|\bdiscount\b|\bdollars?\b|\\\$/],
  [P, 1, /\bmiles?\b|\bhours?\b|\bminutes?\b|\bkilometers|\bmeters?\b|\bgrams?\b|\bpounds?\b|\binches?\b|\bfeet\b|\bspeed\b|\bcosts?\b|\bprices?\b|\bpaid\b|\bspent\b|\bstudents?\b|\bages?\b|\byears? old|\btemp(?:erature)?\b|\beach\b|\btotal\b|\bfraction\b|\bratios?\b|\brate\b|\brates\b|\bmoney\b|\bscore/],
];

// Subject order used to break ties: a probability question stays counting even if it is about circles.
const TIE_ORDER = [C, G, A, N, P];

export function subjectScores(text) {
  const out = {};
  for (const [subject, weight, re] of RULES) if (re.test(text)) out[subject] = (out[subject] ?? 0) + weight;
  return out;
}

/** Returns the best-fitting subject. With no keyword hits, symbolic text is Algebra and plain text Prealgebra. */
export function classifySubject(text) {
  const scores = subjectScores(text);
  let best = null;
  for (const s of TIE_ORDER) if (best === null || (scores[s] ?? 0) > (scores[best] ?? 0)) best = s;
  return (scores[best] ?? 0) > 0 ? best : /\^|\$|\\|=/.test(text) ? A : P;
}
