/*
 * Converts a downloaded past-question pack (one folder per subject, with a
 * By-Topic folder of HTML sheets) into scripts/data/past/<exam>-<subject>.json,
 * which seed-past.js loads.
 *
 *   node scripts/convert-past-questions.js <pack folder> <subject slug> [--katex <path to katex>] [--images <folder>]
 *   e.g. node scripts/convert-past-questions.js "C:/Users/me/Downloads/Physics/Physics" physics \
 *          --katex ../Dolearnn-Frontend/node_modules/katex/dist/katex.js \
 *          --images ../Dolearnn-Frontend/public/question-images/jamb
 *
 * Question text is stored as plain text. Simple superscripts, subscripts and
 * Greek letters become Unicode; anything harder (fractions, roots) stays as
 * LaTeX between \( and \), which the app renders with KaTeX. With --katex each
 * LaTeX fragment is test-rendered and questions that fail are left out.
 *
 * A question is left out when it cannot be answered as stored: no options, no
 * marked answer, blank or repeated options, or wording that points at a diagram
 * the pack does not contain. The script prints how many were dropped and why.
 *
 * With --images each diagram is saved into that folder (the frontend serves
 * it from /question-images/jamb/), so questions never depend on another site.
 * Without it, questions that have a diagram are left out. A diagram listed in
 * scripts/data/past/held-images.json (another site's watermark) is never
 * served: the file is moved out of the images folder into
 * scripts/data/past/raw/to-redraw/ and its question waits there, listed in
 * to-redraw/<subject>.json, until our own drawing is saved in the images
 * folder as <same name>.svg. The next run then uses the drawing.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const EXAM = 'jamb';
const IMAGE_BASE = '/question-images/jamb/';

// Pack topic file prefix -> our topic. Packs sort questions into finer topics
// than ours, and not always correctly, so they are folded into our broad ones.
const SUBJECTS = {
  physics: {
    name: 'Physics',
    sortOrder: 3,
    topics: {
      '01': ['measurement-units', 'Measurement and Units'],
      '02': ['mechanics', 'Mechanics'],
      '03': ['mechanics', 'Mechanics'],
      '04': ['mechanics', 'Mechanics'],
      '05': ['mechanics', 'Mechanics'],
      '06': ['mechanics', 'Mechanics'],
      '07': ['mechanics', 'Mechanics'],
      '08': ['heat-thermal-physics', 'Heat and Thermal Physics'],
      '09': ['waves-optics', 'Waves and Optics'],
      '10': ['waves-optics', 'Waves and Optics'],
      '11': ['electricity-magnetism', 'Electricity and Magnetism'],
      '12': ['electricity-magnetism', 'Electricity and Magnetism'],
      '13': ['electricity-magnetism', 'Electricity and Magnetism'],
      '14': ['modern-physics', 'Modern Physics'],
      '99': ['general-physics', 'General Physics'],
    },
  },
  'use-of-english': {
    name: 'Use of English',
    sortOrder: 1,
    topics: {
      comprehension: ['comprehension', 'Comprehension and Cloze Passages'],
      text: ['prescribed-text', 'Prescribed Reading Text'],
      vocabulary: ['vocabulary', 'Vocabulary'],
      interpretation: ['sentence-interpretation', 'Sentence Interpretation'],
      oral: ['oral-english', 'Oral English'],
      figures: ['figures-of-speech', 'Figures of Speech'],
      spelling: ['spelling', 'Spelling'],
      idioms: ['idioms-expressions', 'Idioms and Expressions'],
      grammar: ['grammar-structure', 'Grammar and Structure'],
    },
    classify(wording, hasPassage) {
      if (hasPassage) return 'comprehension';
      if (/\b(is|are|was) based on\b|\bbased on .{3,60}['’]s\b|\bin the (novel|text|play|book)\b|\b(novel|protagonist)\b/i.test(wording)) return 'text';
      if (/\bstress|rhyme|vowel|consonant|sound|syllable|emphatic|pronounc|phonetic|intonation/i.test(wording)) return 'oral';
      if (/figure of speech|figures of speech|literary device|metaphor|simile|irony|personification|hyperbole/i.test(wording)) return 'figures';
      if (/spel(t|led|ling)/i.test(wording)) return 'spelling';
      if (/nearest in meaning|opposite in meaning|same meaning|closest in meaning|synonym|antonym|means the same/i.test(wording)) return 'vocabulary';
      if (/idiom|proverb/i.test(wording)) return 'idioms';
      if (/best (explains?|conveys?|interprets?|expresses)|interpretation|best explanation|the meaning of the (sentence|statement|information)|explains the information/i.test(wording)) return 'interpretation';
      return 'grammar';
    },
  },
  mathematics: {
    name: 'Mathematics',
    sortOrder: 2,
    topics: {
      number: ['number-numeration', 'Number and Numeration'],
      algebra: ['algebra', 'Algebra'],
      geometry: ['geometry-mensuration', 'Geometry and Mensuration'],
      trig: ['trigonometry', 'Trigonometry'],
      stats: ['statistics-probability', 'Statistics and Probability'],
      sets: ['sets-logic', 'Sets and Logic'],
      matrices: ['matrices-determinants', 'Matrices and Determinants'],
      calculus: ['calculus', 'Calculus'],
    },
    // The first rule that matches wins, so the narrower topics come first.
    classify(wording) {
      const has = (pattern) => pattern.test(wording);
      if (has(/differentiat|integrat|derivative|\\int\b|\\frac\s*\{d[a-z]\}\s*\{d[a-z]\}|\bdy\s*\/\s*dx|rate of change|turning point|stationary point|maximum value of|minimum value of|maximum point|minimum point|gradient of the curve|area under the curve|\\lim\b/i)) return 'calculus';
      if (has(/matri(x|ces)|determinant|pmatrix|vmatrix|bmatrix|\\begin\{array\}|singular/i)) return 'matrices';
      if (has(/\\cap\b|\\cup\b|\bvenn\b|\bsubsets?\b|universal set|\bsets?\b|∩|∪|binary operation|\\ast\b|\boperation\b|truth table|\bimplies\b/i)) return 'sets';
      if (has(/\bmean\b|\bmedian\b|\bmode\b|\bmodal\b|probabilit|standard deviation|variance|frequenc|histogram|pie chart|bar chart|\bdice?\b|\bcoins?\b|at random|permutation|combination|how many ways|number of ways|arrange|\bcommittee\b|\bscores?\b|\bmarks\b.*\bstudents\b|distribution|quartile|percentile/i)) return 'stats';
      if (has(/\\(sin|cos|tan|sec|cosec|cot)\b|\b(sin|cos|tan)\s*[\dθxA(]|bearing|angle of (elevation|depression)|sine rule|cosine rule|radians?\b/i)) return 'trig';
      if (has(/triangle|circle|radius|diameter|\bareas?\b|volume|perimeter|polygon|\bangles?\b|chord|tangent|locus|cylinder|\bcone\b|sphere|rectangle|rectangular|\bsquare\b(?! root)|parallel|perpendicular|straight line|gradient|coordinates?|distance between|mid-?point|latitude|longitude|sector|\barc\b|trapezium|rhombus|quadrilateral|parallelogram|prism|pyramid|cuboid|\bcube\b|diagonal|hexagon|pentagon|\\angle|\\triangle|\bdiagram\b|\bfigure\b|equation of the line|intercept|\bslope\b/i)) return 'geometry';
      if (has(/\bbase\b|standard form|significant figures?|decimal places?|per ?cent|%|\bratio\b|interest|profit|\bloss\b|logarithm|\\log\b|\blog\b|\bsurds?\b|\\sqrt|indices|approximat|l\.?c\.?m|h\.?c\.?f|\bprime\b|modulo|\bmod\b|binary|discount|commission|\btax\b|\brate\b|proportion|exchange|\bcost\b|\bprice\b|\bsalary\b|\bshare[sd]?\b|\bfractions?\b|evaluate|simplify.*\d\s*(\\times|\\div|×|÷)|recurring|rational|irrational|\bvaries\b|variation/i)) return 'number';
      return 'algebra';
    },
  },
  chemistry: {
    name: 'Chemistry',
    sortOrder: 4,
    topics: {
      '01': ['separation-techniques', 'Separation Techniques & Purification'],
      '02': ['atomic-structure-bonding', 'Atomic Structure and Bonding'],
      '03': ['atomic-structure-bonding', 'Atomic Structure and Bonding'],
      '04': ['gas-laws', 'Gas Laws & Kinetic Theory'],
      '05': ['stoichiometry', 'Stoichiometry'],
      '06': ['water-solutions', 'Water, Solutions & Solubility'],
      '07': ['acids-bases-salts', 'Acids, Bases and Salts'],
      '08': ['redox-electrochemistry', 'Redox and Electrochemistry'],
      '09': ['rates-equilibrium', 'Rates, Equilibrium & Energetics'],
      '10': ['rates-equilibrium', 'Rates, Equilibrium & Energetics'],
      '11': ['metals-non-metals', 'Metals, Non-metals & Industry'],
      '12': ['metals-non-metals', 'Metals, Non-metals & Industry'],
      '13': ['organic-chemistry', 'Organic Chemistry'],
      '14': ['nuclear-environmental-chemistry', 'Nuclear & Environmental Chemistry'],
      '99': ['general-chemistry', 'General Chemistry'],
    },
  },
  biology: {
    name: 'Biology',
    sortOrder: 5,
    topics: {
      evolution: ['evolution-adaptation', 'Evolution and Adaptation'],
      genetics: ['heredity-variation', 'Heredity and Variation'],
      ecology: ['ecology', 'Ecology'],
      reproduction: ['reproduction-growth', 'Reproduction and Growth'],
      coordination: ['coordination-senses', 'Coordination, Hormones and Senses'],
      nutrition: ['nutrition-digestion', 'Nutrition and Digestion'],
      transport: ['transport-respiration-excretion', 'Transport, Respiration and Excretion'],
      support: ['support-movement', 'Support and Movement'],
      cells: ['cell-biology', 'Cell Biology'],
      variety: ['variety-of-organisms', 'Variety of Organisms'],
    },
    // The question is tried first, then its options (diagram questions such as
    // "the part labelled IV is" only name the topic in their options).
    classify(wording, hasPassage, optionWording = '') {
      return this.pick(wording) || this.pick(optionWording) || 'variety';
    },
    // The first rule that matches wins, so the narrower topics come first.
    pick(text) {
      const has = (pattern) => pattern.test(text);
      if (has(/evolution|darwin|lamarck|natural selection|survival of the fittest|fossil|use and disuse|vestigial|homologous|analogous|adaptive radiation|mimicry|camouflage|adaptation/i)) return 'evolution';
      if (has(/heredit|inherit|gene\b|genes\b|genetic|genotype|phenotype|allele|dominant|recessive|chromosom|mendel|crossing|cross between|offspring|\bF[12]\b|hybrid|homozygous|heterozygous|sex-linked|sex linkage|blood group|mutation|variation|\bDNA\b|\bRNA\b|codon|haemophilia|colour blind|sickle|twins/i)) return 'genetics';
      if (has(/\b(kingdom|phylum|phyla|class(ify|ified|ification)|taxonom|binomial|monera|protist|protoctist|bryophyt|pteridophyt|spermatophyt|gymnosperm|angiosperm|monocot|dicot|thallophyt|chordat|arthropod|annelid|mollus|coelenterat|platyhelminth|nematod|echinoderm|crustacea|arachnid|myriapod|amphibia|reptil|mammal(s|ia)\b|aves\b|pisces|insecta)\b/i)) return 'variety';
      if (has(/disease|malaria|cholera|typhoid|tubercul|polio|bilharz|schistosom|onchocerc|river blindness|dracuncul|guinea worm|sleeping sickness|trypanosom|leprosy|gonorrh|syphilis|\bAIDS\b|\bHIV\b|vaccin|immuni[sz]|causative agent|pathogen|epiphyte|saprophyt|feeding relationship|omnivore|herbivore|carnivore|detritus|hygrometer|photometer|anemometer|rain ?gauge|secchi|wind vane|instrument (used )?for measuring|salinity|turbidity|humidity|global warming|greenhouse|ozone|nitrif|denitrif|rhizobium|nitrobacter|azotobacter|social insects|caste|termite|\bpests?\b|economic importance/i)) return 'ecology';
      if (has(/ecolog|ecosystem|habitat|population|community|food chain|food web|trophic|producer|consumer|decomposer|predat|prey|parasit|symbio|mutualism|commensal|biome|savanna|rain ?forest|mangrove|desert|pollut|nitrogen cycle|carbon cycle|water cycle|succession|quadrat|transect|abundance|density|conserv|deforest|erosion|\bsoil\b|humus|leaching|climate|rainfall|pyramid of|niche|competition|biotic|abiotic|epidemic|disease vector|vector of|zonation/i)) return 'ecology';
      if (has(/reproduc|pollinat|fertili[sz]|zygote|embryo|\bovary\b|ovule|ovum|\bova\b|sperm|testes|testis|gamete|menstrua|placenta|pregnan|uterus|womb|seed|germinat|fruit|flower|stamen|carpel|pistil|anther|stigma|style\b|petal|sepal|budding|binary fission|spore|vegetative propagation|metamorphosis|larva|pupa|nymph|growth|meiosis|mitosis|cell division|dormancy|cotyledon|epigeal|hypogeal/i)) return 'reproduction';
      if (has(/nerv|neuron|brain|cerebr|cerebellum|medulla|spinal|reflex|synapse|hormone|endocrine|gland|insulin|adrenalin|thyroxin|pituitary|auxin|tropism|tactic|taxis|nastic|stimul|\beye\b|retina|lens|cornea|\bear\b|cochlea|sense organ|receptor|homeostasis|coordinat|response/i)) return 'coordination';
      if (has(/nutri|digest|enzyme|food test|benedict|fehling|biuret|iodine solution|starch|protein|vitamin|mineral|carbohydrate|lipid|\bfats?\b|\bdiet\b|deficiency|teeth|tooth|dental|stomach|intestine|duoden|ileum|liver|bile|pancrea|saliva|alimentary|photosynthe|chlorophyll|holozoic|saprophyt|autotroph|heterotroph|carnivorous plant|insectivorous|dentition|mouth ?parts?|absorption of food/i)) return 'nutrition';
      if (has(/transport|blood|heart|arter|vein|capillar|circulat|lymph|plasma|red cells|white cells|platelet|haemoglobin|xylem|phloem|transpir|osmosis|diffusion|turgor|plasmolys|root hair|respirat|breath|lungs?|alveol|trachea|bronch|gills?|spiracle|anaerobic|aerobic|ferment|\bATP\b|glycolysis|excret|kidney|nephron|urine|urea|sweat|skin|stomata|lenticel|contractile vacuole|malpighian|flame cell|nephridi/i)) return 'transport';
      if (has(/skelet|bone|vertebra|joint|muscle|cartilage|ligament|tendon|movement|locomotion|limb|girdle|skull|femur|humerus|scapula|pelvi|atlas|axis|exoskeleton|endoskeleton|support/i)) return 'support';
      if (has(/\bcells?\b|nucleus|cytoplasm|organelle|mitochondri|ribosome|chloroplast|vacuole|cell wall|cell membrane|endoplasmic|golgi|lysosome|protoplasm|tissue|organ system|unicellular|multicellular|colon(y|ial)|levels of organi[sz]ation|organi[sz]ation of life/i)) return 'cells';
      if (has(/cerebellum|hypothalamus|epididymis|oviduct|gall bladder|ptyalin|amylase|pepsin|trypsin|lipase|dental formula|\bi\d\/\d|incisor|molar|canine/i)) {
        if (/cerebellum|hypothalamus/i.test(text)) return 'coordination';
        if (/epididymis|oviduct/i.test(text)) return 'reproduction';
        return 'nutrition';
      }
      return null;
    },
  },
  'agricultural-science': {
    name: 'Agricultural Science',
    sortOrder: 18,
    topics: {
      machinery: ['farm-machinery', 'Farm Machinery'],
      economics: ['agricultural-economics', 'Agricultural Economics'],
      animalHealth: ['animal-health', 'Animal Pests and Diseases'],
      cropProtection: ['crop-protection', 'Weeds, Crop Pests and Diseases'],
      forestry: ['forestry', 'Forestry'],
      soil: ['soil-science', 'Soil Science'],
      animal: ['animal-production', 'Animal Production'],
      crop: ['crop-production', 'Crop Production'],
      general: ['general-agriculture', 'General Agriculture, Laws and Reforms'],
    },
    // The question is tried first, then its options.
    classify(wording, hasPassage, optionWording = '') {
      return this.pick(wording) || this.pick(optionWording) || 'general';
    },
    // The first rule that matches wins, so the narrower topics come first.
    pick(text) {
      const has = (pattern) => pattern.test(text);
      if (has(/tractor|plough|plow|harrow|ridger|planter|harvester|sprayer|machine|mechani[sz]|implement|engine|\bgear|clutch|radiator|carburet|spark plug|piston|lubricat|cutlass|\bhoe\b|\bhoes\b|spade|shovel|rake|sickle|hand trowel|secateur|wheelbarrow|watering can|farm tools?|simple tools?|farm power|draught|work animals?|incubator|milking machine|sheller|thresher|\bmower|baler|survey|ranging pole|theodolite|gunter|prismatic compass|measuring tape|farmstead|farm structure|farm building|\bsilo\b|\bcrib\b|\brhumbu\b|processing|preserv|storage of/i)) return 'machinery';
      if (has(/demand|supply|price|\bcost|profit|\bloss\b|income|revenue|capital|credit|\bloan|interest rate|collateral|market|middlem[ae]n|co-?operative|subsid|insurance|budget|account|ledger|inventory|balance sheet|cash|depreciat|appreciat|salvage|valuation|farm records?|farm manager|management|entrepreneur|factors? of production|\blabour\b|diminishing returns|opportunity cost|elasticity|utility|scale of preference|economic|extension|adoption|innovation|diffusion|demonstration plot|farmers'? field|mass media|export|import|tariff|gross|naira|\bN\d|#\d/i)) return 'economics';
      if (has(/newcastle|rinderpest|anthrax|foot[- ]and[- ]mouth|brucellosis|mastitis|coccidiosis|fowl pox|fowl cholera|fowl typhoid|trypanosom|nagana|tsetse|\bticks?\b|\blice\b|\blouse\b|\bmites?\b|tapeworm|roundworm|liver ?fluke|ascaris|helminth|endoparasite|ectoparasite|ringworm|swine fever|aspergillosis|red water|gumboro|marek|bloat|milk fever|scours|vaccin|dipping|drench|deworm|quarantine|zoono|(disease|pest|parasite|infect)[a-z]* (of|in|among) (farm animals?|livestock|cattle|sheep|goats?|pigs?|poultry|fowls?|rabbits?|birds?|chicks?)|(farm animals?|livestock|cattle|sheep|goats?|pigs?|poultry|fowls?|rabbits?|chicks?)[^.]{0,60}(disease|parasite|infect|symptom)/i)) return 'animalHealth';
      if (has(/\bweeds?\b|weeding|herbicide|pesticide|insecticide|fungicide|nematicide|rodenticide|nematode|\bpests?\b|weevil|borer|aphid|mealy ?bug|grasshopper|locust|army ?worm|cutworm|capsid|mirid|quelea|rodent|grasscutter damage|blight|\brust\b|\bsmut\b|mosaic|rosette|black pod|swollen shoot|leaf spot|damping[- ]off|wilt\b|mildew|streak|cercospora|pathogen|\bfung(us|i|al)\b|viral|virus|bacteri|disease|biological control|cultural control|chemical control|imperata|striga|tridax|chromolaena|siam weed|spear grass|elephant grass as a weed/i)) return 'cropProtection';
      if (has(/forest|timber|\bwood\b|\blogs?\b|logging|sawmill|silvicultur|afforest|deforest|reforest|regenerat|taungya|agro-?forestry|shelter ?belt|wind ?break|\btrees?\b|iroko|obeche|mahogany|teak|gmelina|wildlife|game reserve|bush burning|ornamental|horticultur|landscap|\blawn|hedge|floricultur/i)) return 'forestry';
      if (has(/\bsoils?\b|\bloam|\bclay|\bsand\b|sandy|\bsilt|humus|organic matter|texture|structure|profile|horizon|porosity|capillar|water[- ]holding|\bpH\b|acidi|alkalin|liming|\blime\b|leach|erosion|irrigat|drainage|fertili[sz]er|manur|compost|mulch|nutrient|nitrogen|phosph|potassium|potash|\bNPK\b|urea|ammonium|trace element|micro-?nutrient|macro-?nutrient|nitrif|denitrif|\bcycle\b|rock|weathering|igneous|sedimentary|metamorphic|granite|parent material|bush fallow|land clearing|tillage|conservation|rainfall|temperature|humidity|climat|sunlight|wind\b|topograph/i)) return 'soil';
      if (has(/cattle|\bcows?\b|\bbulls?\b|heifer|calf|calves|sheep|\bewes?\b|\brams?\b|lambs?|goats?|\bkids?\b|\bpigs?\b|\bsows?\b|\bboars?\b|piglet|swine|farrow|poultry|fowls?|\bhens?\b|cock|chicks?|broiler|layers?\b|pullet|\beggs?\b|brood|hatch|turkey|\bducks?\b|rabbit|\bdoe\b|\bbuck\b|\bfish|fingerling|tilapia|pond|aquacultur|apicultur|\bbees?\b|honey|snail|livestock|farm animals?|ruminant|rumen|reticulum|omasum|abomasum|gizzard|\bcrop of\b|\budder|\bmilk|lactat|colostrum|oestr|\bheat period|gestation|parturition|artificial insemination|castrat|dehorn|debeak|\bbreeds?\b|breeding|cross-?breed|in-?breed|\bn'?dama|white fulani|muturu|zebu|sokoto|yankasa|\bfeeds?\b|feeding|ration|concentrate|roughage|\bhay\b|silage|forage|fodder|pasture|grazing|paddock|range ?land|legume pasture|stocking|carcass|\bmeat\b|\bbeef|mutton|pork|\bhides?\b|wean|litter|testosterone|oestrogen|progesterone|oxytocin|sperm|ovary|ovul|uterus|testes|pituitary|monogastric|digest/i)) return 'animal';
      if (has(/\bcrops?\b|maize|\brice\b|sorghum|guinea corn|millet|wheat|\byams?\b|cassava|cocoyam|potato|cowpea|groundnut|soya ?bean|\bbeans?\b|\bcocoa|oil ?palm|rubber|cotton|coffee|kola|citrus|orange|mango|banana|plantain|pineapple|pawpaw|tomato|\bokra|pepper|onion|vegetable|cereal|legume|tuber|\bseeds?\b|seedling|nursery|germinat|viability|dormancy|planting|sowing|transplant|spacing|thinning|supplying|staking|pruning|harvest|\byields?\b|propagat|budding|grafting|layering|cutting|sucker|rotation|cropping|mono-?cultur|inter-?crop|pollinat|\bflowers?\b|\bfruits?\b|\bleaf\b|leaves|\broots?\b|\bstems?\b|photosynth|transpir|variet|hybrid|gene|chromosom|mendel|heterosis|allele|genotype|phenotype|dominan|recessive|plant breed|introduction|selection/i)) return 'crop';
      if (has(/land tenure|land use|land ?use decree|communal|leasehold|freehold|inherit|subsistence|commercial (farming|agriculture)|agricultur(e|al) (in|to) (the )?(nigeria|national|economy|development)|importance of agriculture|problems? of agricultur|government|ministr|\bpolic|programme|operation feed the nation|green revolution|river basin|\bADP\b|\bNAFPP\b|\bDFRRI\b|research institute|\bIITA\b|\bNIFOR\b|\bCRIN\b|\bNRCRI\b|non-?governmental|\bNGO|\bFAO\b|ecolog|ecosystem|vegetation|savanna|rain ?forest zone/i)) return 'general';
      return null;
    },
  },
};

// ---------------------------------------------------------------------------
// Text clean-up
// ---------------------------------------------------------------------------

const ENTITIES = {
  nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", deg: '°', micro: 'µ', times: '×', divide: '÷',
  minus: '−', plusmn: '±', rarr: '→', larr: '←', harr: '↔', rlarr: '⇄', ndash: '–', mdash: '—', lsquo: '‘',
  rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', middot: '·', frac12: '½', frac14: '¼', frac34: '¾',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π',
  rho: 'ρ', sigma: 'σ', omega: 'ω', Omega: 'Ω', epsilon: 'ε', phi: 'φ', radic: '√', infin: '∞', le: '≤',
  aelig: 'æ', eth: 'ð', ccedil: 'ç', rArr: '⇒', int: '∫', part: '∂', empty: '∅',
  ge: '≥', ne: '≠', asymp: '≈', sup2: '²', sup3: '³', sup1: '¹', equiv: '≡', prop: '∝', there4: '∴',
};

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&([a-zA-Z0-9]+);/g, (whole, name) => (name in ENTITIES ? ENTITIES[name] : whole));
}

const SUP = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', '−': '⁻', '–': '⁻', '=': '⁼', '(': '⁽', ')': '⁾', n: 'ⁿ', x: 'ˣ', y: 'ʸ', o: '°', '°': '°' };
const SUB = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', '−': '₋', '=': '₌', '(': '₍', ')': '₎', n: 'ₙ', x: 'ₓ', o: 'ₒ', a: 'ₐ', e: 'ₑ' };

function toScript(text, map) {
  const out = [...text].map((char) => map[char]);
  return out.every(Boolean) ? out.join('') : null;
}

const GREEK = {
  Omega: 'Ω', theta: 'θ', pi: 'π', alpha: 'α', mu: 'μ', beta: 'β', gamma: 'γ', Delta: 'Δ', lambda: 'λ', phi: 'φ',
  varepsilon: 'ε', epsilon: 'ε', rho: 'ρ', to: '→', rightarrow: '→', times: '×', div: '÷', leq: '≤', geq: '≥',
  Rightarrow: '⇒', rightleftharpoons: '⇌', equiv: '≡', bigtriangleup: 'Δ', triangle: 'Δ', iff: '⇔', circ: '°',
  degree: '°', pm: '±', approx: '≈', neq: '≠', propto: '∝', infty: '∞', sigma: 'σ', omega: 'ω', delta: 'δ', eta: 'η',
};

// State symbols and the like are written on the line: H₂(g), not a subscript.
function plainScript(inner) {
  const match = inner.trim().match(/^(\d*)\s*\(?(g|aq|s|l|I|S)\)?[.,]?$/);
  if (!match || (!match[1] && !/[()]/.test(inner) && !/^(aq|g)$/.test(match[2]))) return null;
  return `${toScript(match[1], SUB) ?? ''}(${match[2].replace('I', 'l').replace('S', 's')})`;
}

// Turns one LaTeX fragment into plain Unicode, or returns null if it needs KaTeX.
function simpleLatex(source) {
  let rest = source.trim();
  let out = '';
  while (rest) {
    let match;
    if ((match = rest.match(/^\s+/))) {
      out += ' ';
    } else if ((match = rest.match(/^([\^_])\s*(?:\{([^{}]*)\}|(\\?[A-Za-z0-9+\-−°]|\\circ))/))) {
      let inner = (match[2] ?? match[3]).trim();
      inner = inner.replace(/\\circ/g, '°').replace(/\\text\s*\{([^{}]*)\}/g, '$1');
      if (inner.includes('\\') || inner === '') return null;
      const plain = match[1] === '_' ? plainScript(inner) : null;
      const script = plain ?? toScript(inner.replace(/\s/g, ''), match[1] === '^' ? SUP : SUB);
      if (!script) return null;
      out += script;
    } else if ((match = rest.match(/^\\text\s*\{([^{}]*)\}/))) {
      out += match[1];
    } else if ((match = rest.match(/^\\([A-Za-z]+)/))) {
      if (!(match[1] in GREEK)) return null;
      out += GREEK[match[1]];
    } else if ((match = rest.match(/^\\[,;: ]/))) {
      out += ' ';
    } else if ((match = rest.match(/^[A-Za-z0-9 .,:;()\[\]+\-−=/%'"<>|°Ωµμ→×]+/))) {
      out += match[0];
    } else {
      return null;
    }
    rest = rest.slice(match[0].length);
  }
  return out;
}

function htmlScript(inner, map, latexMark) {
  const text = decodeEntities(inner.replace(/<[^>]*>/g, '')).trim();
  if (!text) return '';
  if (latexMark === '_') {
    const plain = plainScript(text);
    if (plain) return plain;
  }
  const script = toScript(text.replace(/\s/g, ''), map);
  if (script) return script;
  return /^[A-Za-z0-9 .,+\-−()]+$/.test(text) ? `\\(${latexMark}{\\text{${text}}}\\)` : ` ${text} `;
}

function tableToText(table) {
  const rows = [...table.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((row) =>
    [...row[1].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)]
      .map((cell) => cell[1].replace(/<\/p>\s*<p[^>]*>/gi, ', ').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim())
      .join(' | '),
  );
  return `\n${rows.join('\n')}\n`;
}

// The app shows plain text, so an underlined word ("the underlined word means…")
// is kept as Unicode underlining: a combining low line after each character.
function underline(inner) {
  const text = decodeEntities(inner.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ');
  return [...text].map((char) => (char === ' ' ? ' ' : `${char}\u0332`)).join('').replace(/[<>&]/g, '');
}

/** HTML fragment -> { text, images[] }. */
function clean(html) {
  const images = [];
  let text = html
    // Repair the pack's most common broken delimiters before reading LaTeX.
    .replace(/\\\s+\(/g, '\\(')
    .replace(/<img[^>]*src="([^"]+)"[^>]*>/gi, (_, src) => {
      images.push(src);
      return ' ';
    })
    .replace(/<(u|ins)>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => underline(inner))
    .replace(/<table[\s\S]*?<\/table>/gi, tableToText)
    .replace(/<sup>([\s\S]*?)<\/sup>/gi, (_, inner) => htmlScript(inner, SUP, '^'))
    .replace(/<sub>([\s\S]*?)<\/sub>/gi, (_, inner) => htmlScript(inner, SUB, '_'))
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/li>|<\/tr>/gi, '\n')
    .replace(/<[^>]*>/g, '');
  text = decodeEntities(text)
    .replace(/\u00ad/g, '')
    .replace(/(\d)\s*º/g, '$1°')
    .replace(/º(?=[CFK]\b)/g, '°')
    .replace(/(\d)o(?=[CK]\b)/g, '$1°')
    .replace(/\\\(([\s\S]*?)\\\)/g, (whole, inner) => {
      const simple = simpleLatex(inner);
      return simple === null ? `\\(${inner.replace(/\s+/g, ' ').trim()}\\)` : simple;
    })
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .replace(/ ([,;?])/g, '$1')
    .trim();
  return { text, images };
}

function latexFragments(text) {
  return [...text.matchAll(/\\\(([\s\S]*?)\\\)/g)].map((match) => match[1]);
}

// LaTeX left outside \( \) would show to the learner as raw code.
function hasStrayLatex(text) {
  const outside = text.replace(/\\\(([\s\S]*?)\\\)/g, '');
  return /\\\(|\\\)|\\[a-zA-Z]{2,}|[\^_]\{/.test(outside);
}

// ---------------------------------------------------------------------------
// Does the wording rely on a picture or data the pack does not have?
// ---------------------------------------------------------------------------

const PICTURE_WORDS =
  /\bdiagrams?\b|\b(the|this|in|above|following|from) fig(ure)?s?\b|\bfig(ure)?s?\.? *(\d|above|below|shows?|represents?)|\b(image|picture|illustration|sketch) (above|below|shown)|\b(above|below) (image|picture|illustration|sketch)|\b(graph|circuit|curve|apparatus|set-?up|arrangement|chart|options?|network) (above|below|shown)\b|\b(above|below) (graph|circuit|curve|apparatus|set-?up|arrangement|chart|network)\b|\bas shown\b|\bshown (above|below)\b/i;
const POINTS_BACK =
  /\b(reaction|equation|data|table|information|compound|structure|molecule|hydrocarbon|expression|scheme|conversion|process|formula|series|configuration)s? (given )?(above|below)\b|\b(above|below) (reaction|equation|data|table|information|compound|structure|molecule|hydrocarbon|expression|scheme|conversion|process|formula)\b/i;

function missingPicture(text, hasImage, hasTable) {
  if (hasImage || hasTable) return false;
  if (PICTURE_WORDS.test(text)) return true;
  const back = text.match(POINTS_BACK);
  if (!back) return false;
  // "The reaction above" is fine when the reaction is written before it.
  const before = text.slice(0, back.index);
  const hasContent = /[=→⇌↔⇄]|[A-Z][a-z]?[₀-₉\d]|\d.*\d|\\\(|\bI\.|\bi\)|\(i\)/.test(before);
  return !(before.replace(/\s/g, '').length >= 8 && hasContent);
}

// ---------------------------------------------------------------------------

function parseSheet(html) {
  return html
    .split('<div class="q" onclick')
    .slice(1)
    .map((part) => {
      const meta = part.match(/<div class="meta"><b>Q\d+<\/b><span>([^<]*)<\/span><span>[^<]*<\/span><\/div>/);
      if (!meta) return null;
      const afterMeta = part.slice(part.indexOf(meta[0]) + meta[0].length);
      const firstOption = afterMeta.search(/<div class="opt/);
      const answerAt = afterMeta.indexOf('<div class="ans">');
      const bodyEnd = firstOption >= 0 ? firstOption : answerAt >= 0 ? answerAt : afterMeta.length;
      const options = [
        ...afterMeta.matchAll(/<div class="opt( ok)?"><span>([A-E])<\/span>([\s\S]*?)<\/div>(?=<div class="opt|\s*<div class="ans"|\s*<\/div>)/g),
      ].map((match) => ({ correct: Boolean(match[1]), html: match[3] }));
      const explanation = part.match(/<div class="exp">([\s\S]*?)<\/div>\s*<\/div>\s*<\/div>\s*$/);
      return {
        year: Number((meta[1].match(/\d{4}/) || [])[0]) || null,
        bodyHtml: afterMeta.slice(0, bodyEnd),
        options,
        explanationHtml: explanation ? explanation[1] : '',
      };
    })
    .filter(Boolean);
}

// Told apart by the first bytes: the source site labels its images as text.
function imageExtension(bytes) {
  const head = bytes.subarray(0, 12).toString('latin1');
  if (head.startsWith('\x89PNG')) return '.png';
  if (head.startsWith('\xff\xd8\xff')) return '.jpg';
  if (head.startsWith('GIF8')) return '.gif';
  if (head.startsWith('RIFF') && head.slice(8) === 'WEBP') return '.webp';
  return null;
}

// Saves one diagram (a web address or an embedded data: image) and returns its
// file name, or null if it cannot be fetched or is not an image.
async function saveImage(source, imagesDir) {
  const hash = crypto.createHash('sha1').update(source).digest('hex').slice(0, 16);
  const existing = fs.readdirSync(imagesDir).find((name) => name.startsWith(`${hash}.`));
  if (existing) return existing;
  let bytes;
  const embedded = source.match(/^data:image\/[a-z]+;base64,(.+)$/s);
  if (embedded) {
    bytes = Buffer.from(embedded[1], 'base64');
  } else if (/^https?:\/\//.test(source)) {
    try {
      const response = await fetch(source, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(40000) });
      if (!response.ok) return null;
      bytes = Buffer.from(await response.arrayBuffer());
    } catch {
      return null;
    }
  }
  const extension = bytes && bytes.length >= 200 && bytes.length <= 5_000_000 ? imageExtension(bytes) : null;
  if (!extension) return null;
  const name = hash + extension;
  fs.writeFileSync(path.join(imagesDir, name), bytes);
  return name;
}

function sheetSources(packDir, subject) {
  const topicDir = path.join(packDir, 'By-Topic');
  const sources = [];
  for (const file of fs.readdirSync(topicDir).filter((name) => name.endsWith('.html')).sort()) {
    const topic = subject.topics[file.slice(0, 2)];
    if (!topic) throw new Error(`No topic mapping for ${file}`);
    for (const raw of parseSheet(fs.readFileSync(path.join(topicDir, file), 'utf8'))) sources.push({ topic, raw });
  }
  return sources;
}

const COLLECTED_SITE = 'https://myschool.ng';
const plain = (html) => decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();

// Questions saved by collect-myschool.js. The site gives no topic, so the
// subject's classify() picks one from the wording. A shared passage is put in
// front of each question that uses it, because a question is stored on its own.
function collectedSources(file, subject, drop) {
  if (!subject.classify) throw new Error(`${subject.name} has no classify() for collected questions`);
  const thisYear = new Date().getFullYear();
  const sources = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const row = JSON.parse(line);
    if (row.type && row.type !== 'obj') { drop('no options (theory question)'); continue; }
    if (!row.year || row.year > thisYear) { drop('year missing or in the future on the source site'); continue; }
    let bodyHtml = row.question || '';
    const wording = plain(bodyHtml);
    // "The word in italics": shown underlined, since the app has no italics.
    if (/italic/i.test(wording)) bodyHtml = bodyHtml.replace(/<(\/?)(em|i)>/gi, '<$1u>');
    const marked = /<(u|ins)>/i.test(bodyHtml + row.options.map((option) => option.text).join(''));
    if (/underlin|italic/i.test(wording) && !marked) { drop('says "underlined" but the source lost the underline'); continue; }
    const passageText = row.passage ? plain(row.passage.description) : '';
    // A reference with no passage text is a set book: the question is about the
    // whole book, unless its wording points at a passage we do not have.
    const setBook = Boolean(row.passage) && !passageText;
    if (setBook && /\b(passage|paragraph|extract)\b/i.test(wording)) { drop('passage missing on the source site'); continue; }
    // Diagram file names and site-relative addresses become full addresses.
    bodyHtml = bodyHtml.replace(/(<img[^>]*src=")\/(?!\/)/gi, `$1${COLLECTED_SITE}/`);
    if (row.image) bodyHtml += `<img src="${/^https?:/.test(row.image) ? row.image : `${COLLECTED_SITE}/storage/classroom/${row.image}`}">`;
    if (passageText) bodyHtml = `${row.passage.description}<p></p>${bodyHtml}`;
    const optionWording = row.options.map((option) => plain(option.text || '')).join(' / ');
    const topic = subject.topics[setBook && subject.topics.text ? 'text' : subject.classify(wording, Boolean(passageText), optionWording)];
    if (!topic) throw new Error(`classify() returned an unknown topic for question ${row.id}`);
    sources.push({
      topic,
      raw: {
        year: row.year,
        bodyHtml,
        options: row.options.map((option) => ({ correct: option.id === row.answerId, html: option.image ? `${option.text}<img src="${option.image}">` : option.text })),
        // The source site's explanations are not imported: ours are written
        // separately and kept in explanations/<exam>-<subject>.json.
        explanationHtml: '',
      },
    });
  }
  return sources;
}

async function main() {
  const [packDir, subjectSlug] = process.argv.slice(2);
  const subject = SUBJECTS[subjectSlug];
  if (!packDir || !subject) {
    console.error(`Usage: node scripts/convert-past-questions.js <pack folder> <${Object.keys(SUBJECTS).join('|')}> [--katex <path>]`);
    process.exit(1);
  }
  const katexAt = process.argv.indexOf('--katex');
  const katex = katexAt > 0 ? require(path.resolve(process.argv[katexAt + 1])) : null;
  const imagesAt = process.argv.indexOf('--images');
  const imagesDir = imagesAt > 0 ? path.resolve(process.argv[imagesAt + 1]) : null;
  if (imagesDir) fs.mkdirSync(imagesDir, { recursive: true });

  const heldFile = path.join(__dirname, 'data', 'past', 'held-images.json');
  const held = new Set(fs.existsSync(heldFile) ? JSON.parse(fs.readFileSync(heldFile, 'utf8')).watermarked : []);

  const dropped = {};
  const drop = (reason) => {
    dropped[reason] = (dropped[reason] || 0) + 1;
  };
  const seen = new Set();
  const questions = [];
  const redrawDir = path.join(__dirname, 'data', 'past', 'raw', 'to-redraw');
  const toRedraw = [];
  const collectedFile = path.join(packDir, 'questions.jsonl');
  const sources = fs.existsSync(collectedFile) ? collectedSources(collectedFile, subject, drop) : sheetSources(packDir, subject);

  {
    for (const { topic, raw } of sources) {
      if (raw.options.length < 4) { drop('no options (theory question)'); continue; }
      if (raw.options.filter((option) => option.correct).length !== 1) { drop('no single marked answer'); continue; }

      const body = clean(raw.bodyHtml);
      const options = raw.options.map((option) => clean(option.html));
      if (options.some((option) => option.images.length > 0) || body.images.length > 1) { drop('diagram inside an option / several diagrams'); continue; }
      const optionTexts = options.map((option) => option.text);
      if (body.text.length < 5) { drop('no question text'); continue; }
      if (optionTexts.some((text) => !text)) { drop('blank option'); continue; }
      if (new Set(optionTexts).size !== optionTexts.length) { drop('repeated options'); continue; }
      if (missingPicture(body.text, body.images.length > 0, /<table/i.test(raw.bodyHtml))) { drop('refers to a diagram the pack does not have'); continue; }

      let explanation = clean(raw.explanationHtml).text;
      if (/^no explanation available\.?$/i.test(explanation) || explanation.length < 3) explanation = '';

      const all = [body.text, ...optionTexts];
      if (all.some(hasStrayLatex)) { drop('broken formula'); continue; }
      if (explanation && hasStrayLatex(explanation)) explanation = '';
      if (katex) {
        const renders = (text) =>
          latexFragments(text).every((fragment) => {
            try {
              katex.renderToString(fragment, { throwOnError: true, strict: false });
              return true;
            } catch {
              return false;
            }
          });
        if (!all.every(renders)) { drop('broken formula'); continue; }
        if (explanation && !renders(explanation)) explanation = '';
      }

      const key = `${body.text}|${optionTexts.join('|')}`.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(key)) { drop('duplicate'); continue; }

      let image = null;
      if (body.images[0]) {
        image = imagesDir ? await saveImage(body.images[0], imagesDir) : null;
        if (!image) { drop(imagesDir ? 'diagram could not be saved' : 'has a diagram (run with --images)'); continue; }
      }
      if (image && held.has(image)) {
        fs.mkdirSync(redrawDir, { recursive: true });
        fs.renameSync(path.join(imagesDir, image), path.join(redrawDir, image));
        toRedraw.push({ image, redrawAs: image.replace(/\.\w+$/, '.svg'), year: raw.year, topic: topic[0], text: body.text });
        drop('watermarked diagram removed; waiting for our own drawing');
        continue;
      }
      seen.add(key);

      const row = { year: raw.year, topic: topic[0], text: body.text, options: optionTexts, answer: raw.options.findIndex((option) => option.correct) };
      if (explanation) row.explanation = explanation;
      if (image) row.image = IMAGE_BASE + image;
      questions.push(row);
    }
  }

  const topics = [...new Map(Object.values(subject.topics).map(([slug, name]) => [slug, { slug, name }])).values()];
  const outDir = path.join(__dirname, 'data', 'past');
  fs.mkdirSync(outDir, { recursive: true });
  const outFile = path.join(outDir, `${EXAM}-${subjectSlug}.json`);
  const pack = { exam: EXAM, subject: { slug: subjectSlug, name: subject.name, sortOrder: subject.sortOrder }, topics, questions };
  fs.writeFileSync(
    outFile,
    `{\n${Object.entries(pack)
      .map(([key, value]) =>
        key === 'questions'
          ? `"questions": [\n${value.map((row) => JSON.stringify(row)).join(',\n')}\n]`
          : `${JSON.stringify(key)}: ${JSON.stringify(value)}`,
      )
      .join(',\n')}\n}\n`,
  );

  const redrawFile = path.join(redrawDir, `${subjectSlug}.json`);
  if (toRedraw.length) fs.writeFileSync(redrawFile, `${JSON.stringify(toRedraw, null, 2)}\n`);
  else if (fs.existsSync(redrawFile)) fs.unlinkSync(redrawFile);

  const total = questions.length + Object.values(dropped).reduce((sum, count) => sum + count, 0);
  console.log(`${subject.name}: kept ${questions.length} of ${total} -> ${path.relative(process.cwd(), outFile)}`);
  console.log(`  with a diagram: ${questions.filter((row) => row.image).length}, with an explanation: ${questions.filter((row) => row.explanation).length}, with LaTeX: ${questions.filter((row) => /\\\(/.test(JSON.stringify(row))).length}`);
  const onHold = questions.filter((row) => row.hold).length;
  if (onHold) console.log(`  on hold (import as drafts) ${onHold}: diagram carries another site's watermark`);
  for (const [reason, count] of Object.entries(dropped).sort((a, b) => b[1] - a[1])) console.log(`  left out ${count}: ${reason}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
