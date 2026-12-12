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
  geography: {
    name: 'Geography',
    sortOrder: 15,
    topics: {
      maps: ['earth-and-maps', 'The Earth and Map Reading'],
      nigeria: ['geography-of-nigeria', 'Geography of Nigeria'],
      africa: ['west-africa-africa', 'Regional Geography of West Africa and Africa'],
      hazards: ['environmental-hazards', 'Environmental Hazards and Conservation'],
      population: ['population-settlement', 'Population and Settlement'],
      transport: ['transport-trade', 'Transport and Trade'],
      economic: ['agriculture-industry', 'Agriculture and Industry'],
      climate: ['climate-vegetation', 'Climate and Vegetation'],
      physical: ['physical-geography', 'Physical Geography'],
    },
    // The first rule that matches wins. Map work and the two regional topics
    // come first, so "cocoa in Nigeria" is filed under Nigeria.
    rules: [
      ['maps', /\bmaps?\b|mapped|contour|\bscale\b|representative fraction|\bR\.?F\.?\b|grid reference|bearing|gradient|cross[- ]section|intervisib|conventional sign|spot height|trigonometrical|topographical|survey|compass|latitude|longitude|meridian|great circle|date ?line|time zone|local time|\bG\.?M\.?T\b|standard time|rotation of the earth|revolution of the earth|earth'?s? (rotation|revolution|axis|orbit|shape|circumference)|solstice|equinox|eclipse|solar system|planets?\b|\bmoon\b|tropic of|arctic circle|equator\b|hemisphere|\bG\.?I\.?S\b|geographic information|remote sensing|satellite imag|aerial photo|statistical (map|diagram)|dot map|isopleth|choropleth|bar (chart|graph)|pie chart|flow chart|\bX\b.*\bY\b on the map|in the (area|map)/i],
      ['nigeria', /nigeria|\bniger delta|lagos|kano\b|ibadan|abuja|kaduna|\bjos\b|enugu|port harcourt|calabar|sokoto|maiduguri|\bbenin city|ogun|\boyo\b|ondo|\bedo\b|kwara|benue|kainji|\bchad basin|river niger|river benue|udi|obudu|mambilla|adamawa|\bwarri\b|ajaokuta|aladja|onitsha|\baba\b/i],
      ['africa', /africa|ghana|sahara|sahel|\bnile\b|egypt|kenya|congo|zaire|zambia|zimbabwe|tanzania|uganda|ethiopia|sudan|liberia|sierra leone|senegal|gambia|\bmali\b|niger republic|cote d'?ivoire|ivory coast|cameroon|\btogo\b|\bbenin republic|dahomey|guinea\b|morocco|algeria|libya|tunisia|angola|mozambique|botswana|namibia|kariba|volta|akosombo|aswan|gezira|\brand\b|witwatersrand|copper ?belt|ecowas|kalahari|atlas mountain|fouta|drakensberg|tema\b|accra|kumasi|nairobi|dakar|abidjan|freetown|monrovia|maghreb|suez/i],
      ['hazards', /pollut|hazard|flood|drought|desertification|desert encroachment|deforestation|afforestation|conserv|soil erosion|gully|global warming|greenhouse|ozone|climat(e|ic) change|acid rain|oil spill|waste|environmental (problem|degradation|resource|balance|interaction)|ecosystem|renewable|non-renewable|bush burning|over-?grazing|landslide|tsunami|disaster|sustain/i],
      ['population', /population|migrat|census|birth rate|death rate|mortality|fertility|settlement|urban|rural|\btowns?\b|\bcit(y|ies)\b|village|conurbation|metropolis|hamlet|nucleated|dispersed|linear settlement|slum|overpopulat|under-?populat|density|demograph|emigra|immigra|ethnic|inhabitants/i],
      ['transport', /transport|\broads?\b|rail|\bports?\b|harbou?r|seaport|airport|airline|air ?ways?|water ?ways?|navigab|shipping|canal\b|pipeline|\btrade\b|trading|export|import|commerce|market|communication|telecommunic|tourism|tourist|\bG\.?S\.?M\b|internet|balance of (trade|payment)/i],
      ['economic', /agricultur|farming|\bfarms?\b|farmers?|\bcrops?\b|cocoa|groundnut|cotton|rubber|oil palm|palm (oil|produce)|\brice\b|wheat|maize|millet|sorghum|cassava|\byams?\b|coffee|\btea\b|sugar ?cane|plantation|irrigation|shifting cultivation|bush fallow|crop rotation|mixed farming|pastoral|nomad|cattle|livestock|ranch|dairy|fishing|fisher|lumber|timber|forestry|industr|manufactur|factory|\bmining|\bmines?\b|mineral|petroleum|crude oil|\bcoal\b|iron ore|\btin\b|\bgold\b|diamond|bauxite|copper|uranium|limestone quarr|cement|textile|refiner|hydro-?electric|\bH\.?E\.?P\b|\bpower\b|energy|\bdams?\b|raw material|economic activit|occupation|production of/i],
      ['climate', /climat|weather|rainfall|\brains?\b|rainy|precipitation|temperature|pressure|\bwinds?\b|humidity|\bclouds?\b|\bfog\b|\bdew\b|\bhail|\bsnow|isohyet|isotherm|isobar|barometer|thermometer|anemometer|wind vane|rain gauge|hygrometer|stevenson|atmosphere|troposphere|stratosphere|air mass|\bfronts?\b|cyclone|anticyclone|hurricane|typhoon|tornado|monsoon|harmattan|trade winds|westerlies|doldrum|\bITCZ\b|inter-?tropical|land breeze|sea breeze|insolation|lapse rate|convection|orographic|relief rain|mediterranean|equatorial|tundra|\btaiga|savanna|steppe|prairie|grassland|vegetation|rain ?forest|mangrove|coniferous|deciduous|xerophyt|\bsoils?\b|laterite|humus|podzol|chernozem|soil profile|horizon/i],
      ['physical', /\brocks?\b|igneous|sedimentary|metamorphic|granite|basalt|limestone|volcan|\blava|magma|\bfold|fault|rift|\bhorst|graben|block mountain|mountain|plateau|\bplains?\b|\bhills?\b|valley|\bridge|escarpment|inselberg|landform|relief|earthquake|seismic|\bcrust|mantle|\bcore\b|\bsial|\bsima|tecton|continental drift|weathering|denudation|erosion|deposition|mass wasting|\brivers?\b|stream|drainage|waterfall|meander|ox-?bow|\bdelta|flood ?plain|estuary|levee|tributar|watershed|river capture|glaci|moraine|cirque|corrie|fjord|\bkarst|stalactite|stalagmite|doline|underground water|water table|aquifer|artesian|spring\b|\bwell\b|\bcoast|\bwaves?\b|\btides?\b|tidal|\bbeach|\bcliff|\bspit\b|lagoon|coral|atoll|\breef|\bocean|\bsea\b|\bseas\b|current|salinity|continental shelf|\blakes?\b|desert|\bdunes?\b|barchan|wadi|oasis|yardang|zeugen|deflation|lithosphere|hydrosphere|biosphere/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'physical';
    },
  },
  'computer-studies': {
    name: 'Computer Studies and Coding',
    sortOrder: 21,
    topics: {
      programming: ['programming', 'Programming and Algorithms'],
      networks: ['networks-internet', 'Networks and the Internet'],
      applications: ['applications', 'Application Packages'],
      hardware: ['hardware-software', 'Hardware and Software'],
      basics: ['computer-basics', 'Computer Basics and Number Systems'],
    },
    // The first rule that matches wins.
    rules: [
      // BASIC keywords only count when written in capitals.
      ['programming', /\bBASIC\b|\bREM\b|\bLET [A-Z]|\bPRINT\b|\bGOTO\b|\bGOSUB\b|\bFOR\b.*\bNEXT\b|\bDIM\b|\bSDLC\b|\b(AND|OR|NOT|NAND|NOR|XOR)\b.*\bgate/],
      ['programming', /programming|programmer|(write|writing|written|develop\w*|run|test\w*|correct\w*|errors? in) (a |an |the |of |computer )*program|program (development|design|logic|flow|documentation|instructions?|segment|specification)|algorithm|flow ?chart|pseudo ?code|fortran|cobol|pascal language|\bjava\b|python|\bC\+\+|compiler|interpreter|assembler|translator|machine language|assembly language|high[- ]level|low[- ]level|source code|object code|\bsyntax|debug|\bloops?\b|variables?\b|data type|\barrays?\b|subroutine|logic(al)? (gate|circuit|operator|error)|truth table|boolean|circuit shown|system development|decision table|iteration|selection structure/i],
      ['networks', /network|internet|intranet|extranet|\bLAN\b|\bWAN\b|\bMAN\b|topolog|\bbus\b.*(star|ring)|router|\bswitch\b|\bhub\b|modem|browser|web ?site|web ?page|world wide web|\bwww\b|\bURL\b|\bHTTP|protocol|\bTCP|\bIP\b|e-?mail|search engine|download|upload|\bISP\b|bandwidth|wi-?fi|bluetooth|wireless|\bcables?\b|fibre|fiber|coaxial|twisted pair|server|client|cyber|hack|virus|worm\b|trojan|malware|antivirus|firewall|password|encrypt|phishing|\bspam|piracy|computer (ethics|crime|security)|data security|social media|facebook|chat|video ?conferenc|e-?commerce|\bATM\b|cloud/i],
      ['applications', /word process|ms[- ]?word|microsoft word|spread ?sheet|excel|lotus|work ?sheet|work ?book|\bcells?\b|formula|database|\bDBMS\b|access\b|\brecords?\b|\bfields?\b|\bquery|primary key|foreign key|\bSQL\b|presentation|power ?point|slides?\b|corel ?draw|graphics? (package|software)|desktop publishing|page ?maker|publisher|application (package|software|program)|\bfonts?\b|\bbold\b|italic|underline|mail merge|copy and paste|\bcut\b|\bpaste\b|\bCtrl\b|shortcut|document|format(ting)? (a|the|text|menu)|toolbar|menu bar|ribbon|\bfile (name|extension)|\.docx?|\.xlsx?|data processing|data model|normali[sz]ation|file organi[sz]ation|master file|transaction file|sequential (file|access)|index(ed)? (file|sequential)|random (file|access)/i],
      ['hardware', /hardware|software|operating system|\bO\.?S\b|\bwindows\b|linux|unix|\bDOS\b|android|utilit(y|ies)|device driver|firmware|\bCPU\b|central processing|processor|control unit|\bALU\b|arithmetic (and )?logic unit|\bregisters?\b|memory|\bRAM\b|\bROM\b|\bEPROM|cache|storage|hard ?dis[ck]|floppy|diskette|flash drive|\bCD\b|\bDVD\b|magnetic (tape|disk)|optical|input|output|peripheral|keyboard|\bmouse\b|scanner|joystick|light pen|printer|plotter|monitor|\bVDU\b|\bscreen\b|speaker|microphone|\bOCR\b|\bOMR\b|\bMICR\b|bar ?code|mother ?board|\bports?\b|\bUSB\b|\bbus\b|booting|\bboot\b|\bBIOS\b|\bUPS\b|power supply|system unit/i],
      ['basics', /binary|octal|hexadecimal|denary|decimal|number (system|base)|\bbase (2|8|10|16|two|eight|ten|sixteen)\b|\bbits?\b|\bbytes?\b|nibble|kilobyte|megabyte|gigabyte|\bASCII\b|\bBCD\b|\bEBCDIC\b|generation|abacus|\bENIAC\b|\bUNIVAC\b|\bEDVAC\b|\bEDSAC\b|babbage|pascal(ine)?|napier|slide rule|leibni[zt]z|hollerith|jacquard|von neumann|ada lovelace|vacuum tube|transistor|integrated circuit|\bVLSI\b|microprocessor|analog(ue)?|digital|hybrid|mainframe|super ?computer|mini ?computer|micro ?computer|laptop|palmtop|classification of computer|types? of computer|\bdata\b|information|\bICT\b|computer (is|can be defined|system|room|laboratory|professional|personnel|career)|characteristics of (a )?computer|uses of computer/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'basics';
    },
  },
  'physical-and-health-education': {
    name: 'Physical and Health Education',
    sortOrder: 25,
    topics: {
      firstAid: ['first-aid-safety', 'First Aid, Injuries and Safety'],
      health: ['health-education', 'Health Education and Diseases'],
      nutrition: ['nutrition', 'Food and Nutrition'],
      athletics: ['athletics', 'Athletics (Track and Field)'],
      games: ['games-sports', 'Games and Sports'],
      gymnastics: ['gymnastics-dance', 'Gymnastics, Dance and Aquatics'],
      fitness: ['fitness-body-systems', 'Physical Fitness and Body Systems'],
      foundations: ['foundations-history', 'Foundations, History and Organisation'],
    },
    // The first rule that matches wins.
    rules: [
      ['firstAid', /first[- ]aid|nose ?bleed|bleeding|wound|fracture|sprain|strain\b|dislocat|bruise|concussion|cramp|\bburns?\b|scald|chok|\bCPR\b|resuscitat|bandage|splint|tourniquet|unconscious|faint|shock\b|snake ?bite|injur|accident|\bsafety\b|poisoning/i],
      ['athletics', /athletic|track (event|and field)|\btrack\b|field event|sprint|relay|baton|hurdle|marathon|middle distance|long distance|long jump|high jump|triple jump|pole vault|shot ?put|discus|javelin|hammer throw|throwing event|jumping event|crouch start|starting block|take-?off|\b(100|200|400|800|1500|5000|10,?000) ?m|decathlon|heptathlon|pentathlon|jumping pit|fosbury|cross[- ]country/i],
      ['games', /soccer|football|basket ?ball|volley ?ball|hand ?ball|hockey|tennis|badminton|cricket|base ?ball|soft ?ball|\bgolf|squash|rugby|table tennis|\bgoal|referee|umpire|penalty|\boff ?side|free kick|dribbl|\bserv(e|ice)\b|\bsmash|racket|racquet|shuttle|boxing|wrestling|judo|karate|taekwondo|fencing|combat|ball game|racket game|\bcourt\b|traditional game|\bayo\b|chess|indoor game/i],
      ['gymnastics', /gymnast|vault|somersault|cartwheel|hand ?stand|head ?stand|forward roll|balance beam|parallel bar|tumbling|\bdanc(e|es|er|ing)\b|swimming|swimmer|aquatic|diving|\bpool\b|strokes?\b|rhythmic|locomotor|calisthenic/i],
      ['nutrition', /nutri|\bfoods?\b|\bdiet|vitamin|protein|carbohydrate|\bfats?\b|mineral|calori|fibre|kwashiorkor|rickets|scurvy|obes|malnutrition|balanced diet|water intake|hydrat/i],
      ['health', /health|disease|infect|hygiene|sanit|epidemic|communicable|malaria|cholera|tubercul|\bHIV|AIDS\b|\bSTI|\bSTD|immuni[sz]|vaccin|drug|alcohol|smoking|tobacco|addict|pollut|refuse|sewage|environment|family|sex\b|sexual|pregnan|puberty|adolesc|mental|emotion|stress|consumer|quack|medic(ine|ation)|epilep|diabet|hypertension|cancer|trafficking|ageing|aging|death/i],
      ['fitness', /fitness|exercise|endurance|strength|flexib|agility|\bpower\b|speed|reaction time|cardio|muscle|muscular|\bbones?\b|skelet|joint|heart|blood|lung|respirat|circulat|nerv|posture|postural|kyphosis|lordosis|scoliosis|flat foot|warm(ing)?[- ]?up|cool(ing)?[- ]?down|aerobic|anaerobic|training|body system|\bcells?\b|lever|motion|newton|equilibrium|body mass|massage/i],
      ['foundations', /olympic|all[- ]?africa|commonwealth games|\bNUGA|\bNIPOGA|national sports|festival|\bFIFA|\bCAF\b|\bIOC\b|\bIAAF|federation|association|competition|tournament|knock-?out|round[- ]robin|fixture|league|intramural|extramural|officiat|physical education|recreation|leisure|sports? (administ|psycholog|sociolog|journalis|commission|council)|sparta|athens|greek|ancient|history|coach|objective|career/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'foundations';
    },
  },
  'home-economics': {
    name: 'Home Economics',
    sortOrder: 26,
    topics: {
      clothing: ['clothing-textiles', 'Clothing and Textiles'],
      design: ['art-design', 'Art and Design'],
      child: ['family-child-development', 'Family Living and Child Development'],
      consumer: ['consumer-education', 'Consumer Education and Family Resources'],
      food: ['food-nutrition', 'Food and Nutrition'],
      home: ['home-management', 'Housing and Home Management'],
      basics: ['home-economics-science', 'Meaning of Home Economics and Basic Science'],
    },
    // The first rule that matches wins.
    rules: [
      ['clothing', /cloth(es|ing)|garment|fabric|textile|\byarns?\b|\bfibres?\b(?! in (the )?diet)|cotton|\bsilk|\bwool|linen|nylon|polyester|\brayon|stitch|\bseams?\b|\bsew|needle|thread|thimble|dart\b|pleat|gather|tuck\b|zip\b|button|fasten|pattern (draft|piece)|basic pattern|draft|body measurement|sleeve|collar|hem\b|raw edges|neaten|laundry|launder|starch(ing)? .*(stiff|laundry)|iron(ing)? (board|clothes)|stain|bleach|dyeing|tie and dye|weav|knit|crochet|renovat|wardrobe|dress(es|ing|making)?\b|jeans|fashion|modelling|sulfuri[sz]/i],
      ['design', /\bdesign|\bcolou?rs?\b|\bhue|\bshapes?\b|principles? of art|elements? of art|\bart\b|artist|artifact|artefact|candle|flower arrangement|\bpaint|decorat|sculpt|motif|texture of/i],
      ['child', /famil(y|ies)|marriage|marital|\bwedding|courtship|husband|\bwife|\bbab(y|ies)\b|\bchild|children|infant|toddler|pregnan|antenatal|ante-natal|postnatal|childbirth|\blabour\b|placenta|womb|uterus|breast ?feed|breast milk|wean|immuni[sz]|adolesc|puberty|teenage|sexual|menstruat|foetus|fetus|embryo|parent|sibling|abuse|\bplay\b|hereditary|socialis/i],
      ['consumer', /consumer|budget|income|\bwants?\b|\bneeds\b|shopping|\bbuy(ing)?\b|\bpurchas|market|\bprice|advert|redress|saving|credit|hire purchase|bargain|resource|money management|label(l)?ing|\bSON\b|NAFDAC|entrepreneur|industry|career/i],
      ['food', /\bfoods?\b|cook|nutri|\bmeals?\b|\bmeat|\bfish|\begg|\bmilk|bread|flour|pastr|\bcakes?\b|\bbak(e|ing)|\bboil|\bfry(ing)?\b|steam|roast|grill|stew|soup|sauce|vegetable|fruit|cereal|legume|cassava|\byam\b|\brice\b|protein|vitamin|carbohydrate|\bfats?\b|mineral|calcium|\biron deficien|\bdiet|preserv|\bfreez|refrigerat|recipe|beverage|\btea\b|sugar|spice|season|\btable (setting|manners)|menu|body builder|kwashiorkor|rickets|leaven|yeast|bone and teeth/i],
      ['home', /\bhome\b|\bhouse|hous(e|ing)|kitchen|bed(ding| ?making|room)|furniture|furnish|floor|curtain|carpet|\brug|clean|polish|sanit|refuse|waste|pest|ventilat|lighting|drainage|sewage|equipment|appliance|first[- ]aid|accident|safety|time (and energy )?management|energy|management process|decision|household|hygiene|toilet|bathroom|water supply/i],
      ['basics', /home economics|scien|experiment|mixture|solution|acid|\bbase\b|element|compound|\bcells?\b|\bbody\b|\bleg\b|\bhair|\bskin|organ|digest|blood|temperature|heat|electric|physical change|chemical change/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'home';
    },
  },
  'literature-in-english': {
    name: 'Literature in English',
    sortOrder: 14,
    // Verse is quoted line by line: no blank lines between the lines. Set only
    // for subjects new to the bank, since it changes a question's sourceKey.
    tidyLines: true,
    topics: {
      devices: ['literary-devices', 'Literary Devices'],
      poetry: ['poetry', 'Poetry'],
      drama: ['drama', 'Drama'],
      prose: ['prose', 'Prose'],
      form: ['poetry-form', 'Poetry Form and Metre'],
      oral: ['oral-literature', 'Oral and African Literature'],
      appreciation: ['literary-appreciation', 'Literary Appreciation'],
    },
    // The kind of book each set text is; the title as it should be shown.
    books: [
      ['drama', /romeo and juliet/i, 'Romeo and Juliet'], ['drama', /macbeth/i, 'Macbeth'], ['drama', /she stoops/i, 'She Stoops to Conquer'],
      ['drama', /sons and daughters/i, 'Sons and Daughters'], ['drama', /lion and the jewel/i, 'The Lion and the Jewel'], ['drama', /brother jero/i, 'The Trials of Brother Jero'],
      ['drama', /twelfth night/i, 'Twelfth Night'], ['drama', /julius c(ea|ae)sar/i, 'Julius Caesar'], ['drama', /gods are not to blame/i, 'The Gods Are Not to Blame'],
      ['drama', /wives'? revolt/i, "The Wives' Revolt"], ['drama', /marriage of anansewa/i, 'The Marriage of Anansewa'], ['drama', /\bothello\b/i, 'Othello'],
      ['drama', /\bhamlet\b/i, 'Hamlet'], ['drama', /attahiru/i, 'Attahiru'], ['drama', /morountodun/i, 'Morountodun'], ['drama', /ovonramwen/i, 'Ovonramwen Nogbaisi'],
      ['drama', /arms and the man/i, 'Arms and the Man'], ['drama', /harvest of corruption/i, 'Harvest of Corruption'], ['drama', /antony (&|and) cleopatra/i, 'Antony and Cleopatra'],
      ['drama', /look back in anger/i, 'Look Back in Anger'], ['drama', /as you like it/i, 'As You Like It'], ['drama', /kongi's harvest/i, "Kongi's Harvest"],
      ['drama', /the new man/i, 'The New Man'], ['drama', /\btempest\b/i, 'The Tempest'], ['drama', /women of owu/i, 'Women of Owu'], ['drama', /\bozidi\b/i, 'Ozidi'],
      ['prose', /great expectation/i, 'Great Expectations'], ['prose', /nineteen eighty/i, 'Nineteen Eighty-Four'], ['prose', /animal farm/i, 'Animal Farm'],
      ['prose', /joys? of motherhood/i, 'The Joys of Motherhood'], ['prose', /beautiful ones/i, 'The Beautiful Ones Are Not Yet Born'], ['prose', /mayor of casterbridge/i, 'The Mayor of Casterbridge'],
      ['prose', /man and the medal/i, 'The Old Man and the Medal'], ['prose', /man and the sea/i, 'The Old Man and the Sea'], ['prose', /second[- ]class citizen/i, 'Second Class Citizen'],
      ['prose', /stillborn/i, 'The Stillborn'], ['prose', /arrow of god/i, 'Arrow of God'], ['prose', /mine boy/i, 'Mine Boy'], ['prose', /so long a letter/i, 'So Long a Letter'],
      ['prose', /so the path/i, 'So the Path Does Not Die'], ['prose', /witness(es)? to tears/i, 'Witnesses to Tears'], ['prose', /lord of the flies/i, 'Lord of the Flies'],
      ['prose', /things fall apart/i, 'Things Fall Apart'], ['prose', /tess of the/i, "Tess of the D'Urbervilles"], ['prose', /african child/i, 'The African Child'],
      ['prose', /native son/i, 'Native Son'], ['prose', /wuthering heights/i, 'Wuthering Heights'], ['prose', /path of lucas/i, 'Path of Lucas: The Journey He Endured'],
      ['prose', /redemption road/i, 'Redemption Road'], ['prose', /mission to kala/i, 'Mission to Kala'], ['prose', /the victims/i, 'The Victims'], ['prose', /\bfragments\b/i, 'Fragments'],
      ['prose', /water lily/i, 'The Triumph of the Water Lily'], ['prose', /\bfaceless\b/i, 'Faceless'], ['prose', /lonely days/i, 'Lonely Days'], ['prose', /zambia shall/i, 'Zambia Shall Be Free'],
      ['prose', /unexpected joy/i, 'Unexpected Joy at Dawn'], ['prose', /narrow path/i, 'The Narrow Path'], ['prose', /kossoh town/i, 'Kossoh Town Boy'], ['prose', /the concubine/i, 'The Concubine'],
      ['prose', /purple hibiscus/i, 'Purple Hibiscus'], ['prose', /woman in her prime/i, 'A Woman in Her Prime'], ['prose', /no longer at ease/i, 'No Longer at Ease'],
      ['prose', /family and other animals/i, 'My Family and Other Animals'], ['prose', /mister johnson/i, 'Mister Johnson'], ['prose', /tell freedom/i, 'Tell Freedom'],
      ['prose', /tom sawyer/i, 'The Adventures of Tom Sawyer'], ['prose', /silas marner/i, 'Silas Marner'], ['prose', /middle passage/i, 'The Middle Passage'],
      ['poetry', /canterbury tales/i, 'The Canterbury Tales'],
    ],
    // First match wins; these sort the questions that are not on a set book.
    rules: [
      ['poetry', /selected poems|west african verse|poems? of black africa|new poetry|hearty garlands|\bthe poem\b.*\b(by|of)\b|'s poem|poem,? '|in the poem '/i],
      ['oral', /oral (literature|tradition|narrative|poetry)|folk ?(tale|lore|song)|\bmyth|legend|proverb|riddle|\bgriot|trickster|african (literature|poetry|writer|drama|novel)|epic|fable|incantation|dirge/i],
      ['form', /sonnet|stanza|\brhym|\bmet(re|er|ric|rical)\b|iamb|trochee|anapa?est|dactyl|spondee|\bfoot\b|\bfeet\b|quatrain|couplet|octave|sestet|tercet|blank verse|free verse|scansion|enjamb|run-on|caesura|ballad|\bode\b|\belegy|elegiac|\blyric|pastoral|limerick|villanelle|refrain|poetic licen|verse form/i],
      ['drama', /\bdrama|\bplays?\b|playwright|\bstage|theatre|tragedy|tragic|comedy|comic relief|soliloqu|\baside\b|\bacts?\b|\bscenes?\b|\bactors?\b|catastrophe|denouement|protagonist|antagonist|hamartia|catharsis|dramatis|costume|audience|prologue|epilogue|chorus|farce|melodrama|opera\b|pantomime|\bmime\b|tetralogy/i],
      ['appreciation', /literary appreciation|\b(lines?|passage|extract|excerpt|stanza|verse)\b.{0,25}\b(above|is|are|suggest|show|express|quoted|illustrat|contain|describ|depict|convey)|the (speaker|poet|persona|writer)\b|the (mood|tone|subject matter|theme|dominant)/i],
      ['prose', /\bnovel|\bprose|narrat|point of view|\bfiction|short story|\bplot\b|\bsub-?plot|flashback|\bsetting|biograph|memoir|bildungsroman|picaresque|episodic|epistolary|stream of consciousness|novella|characteri[sz]/i],
      ['poetry', /\bpoem|\bpoet(ry|ic|s)?\b/i],
    ],
    classify(wording, hasPassage, optionWording = '', bookTitle = '') {
      const book = this.books.find(([, pattern]) => pattern.test(wording)) || this.books.find(([, pattern]) => pattern.test(bookTitle));
      if (book) return book[0];
      if (bookTitle) return 'poetry';
      if (hasPassage) return 'appreciation';
      return pickTopic(this.rules, wording) || 'devices';
    },
    // Extracts are normally quoted in the question itself. True when a question
    // points at one that is not there.
    missingExtract(wording) {
      const own = wording.replace(/.*?based? on.*?(\.|principles|appreciation)\s/i, '');
      const points = /\b(passage|extract|excerpt|lines?|stanza|verse|quotation|quote|speaker|sentence|expression|statement|dialogue|poem)\b.{0,12}\babove\b|\babove\b.{0,12}\b(passage|extract|excerpt|lines?|stanza|verse|quotation|speaker|sentence|poem)\b|\bin this (passage|extract|excerpt|line)\b/i;
      return points.test(own) && own.length < 120 && /^\s*(the|what|which|who|in (the|this)|from)\b/i.test(own) && !/['"‘’“”].{12,}['"‘’“”]/.test(own);
    },
    // Names the set book when the question does not. A question that names any
    // known set book is left alone (the source sometimes files it under another).
    setBookLabel(bookTitle, wording) {
      if (/based? on/i.test(wording) || this.books.some(([, pattern]) => pattern.test(wording))) return '';
      const book = this.books.find(([, pattern]) => pattern.test(bookTitle));
      return book ? `This question is based on ${book[2]}.` : '';
    },
  },
  government: {
    name: 'Government',
    sortOrder: 11,
    tidyLines: true,
    topics: {
      concepts: ['basic-concepts', 'Basic Concepts of Government'],
      constitution: ['constitution', 'Constitutions and Systems of Government'],
      arms: ['arms-of-government', 'Arms of Government'],
      elections: ['electoral-process', 'Elections and Political Parties'],
      history: ['nigerian-history', 'Nigerian Constitutional History'],
      organisations: ['international-organisations', 'International Organisations'],
      foreign: ['foreign-policy', 'Foreign Policy'],
      precolonial: ['pre-colonial-systems', 'Pre-colonial Political Systems'],
      administration: ['public-administration', 'Public Administration and Local Government'],
      military: ['military-rule-federalism', 'Military Rule and Federalism in Nigeria'],
    },
    // The first rule that matches wins.
    rules: [
      ['organisations', /\bO\.?A\.?U\b|organi[sz]ation of african unity|african union|\bA\.?U\b|ECOWAS|economic community of west|\bU\.?N\.?(O|ESCO|ICEF|DP)?\b|united nations|security council|secretary[- ]general|commonwealth(?! of nigeria)|\bOPEC\b|petroleum exporting|league of nations|ECOMOG|international (organi[sz]ation|court)|world bank|\bIMF\b|\bNATO\b|\bWHO\b(?= |$)(?=.*health)|\bNEPAD\b|specialised agenc/],
      ['foreign', /foreign (policy|relation|affairs|minist)|non-?align|diplomati?c|diplomacy|apartheid|afro-?centric|technical aid corps|bakassi|frontline state|bilateral|multilateral|national interest|concert of medium|(diplomatic relations|embassy|high commission)|decoloni[sz]ation|big brother/i],
      ['precolonial', /pre-?colonial|\balaafin|\boyo\b|\boba\b|ogboni|oyomesi|bashorun|yoruba (political|traditional|kingdom|empire|constitution)|hausa[- /]*fulani|\bemir(s|ate|ates)?\b|sokoto|caliph|jihad|\balkali|\bigbo (political|traditional|society|communit)|(traditional|acephalous) .*(igbo|society|system|rule)|age[- ]?grade|acephalous|umunna|\bofo\b|\bozo\b|waziri|galadima|sarkin|aremo|\bbaale\b|sarauta|segmentary|kanem|\btiv\b|palace|traditional political/i],
      ['history', /indirect rule|lugard|clifford|richards|macpherson|lyttleton|lyttelton|colon(y|ial)|amalgamation|protectorate|warrant chief|nationalis[mt]|macaulay|azikiwe|\bzik\b|awolowo|independence|self[- ]?government|(19(14|22|46|51|54|57|58|60)) constitution|constitution of 19|willink|minorit(y|ies)|legislative council|royal niger company|goldie|aba women|native (authority|court)|constitutional (conference|development)|\bNCNC\b|\bNNDP\b|nigerian youth movement|lagos youth|\bN\.?Y\.?M\b|\bWASU\b|national congress of british|egba|taxation .*women|motion for/i],
      ['military', /military|\bcoup|gowon|murtala|obasanjo|buhari|babangida|abacha|abdulsalami|shonekan|ironsi|civil war|biafra|aburi|creation of (more )?states|state creation|states were created|states? (was|were) created|region was created|mid-?west|revenue allocation|derivation|federalism|federal character|federation|federal structure|nigerian federa|decree|unification|1966|interim national government|quota system|resource control|niger delta/i],
      ['administration', /civil serv|public (corporation|service|enterprise|administration|complaint)|local government|ombudsman|bureaucra|statutory corporation|privati[sz]|commerciali[sz]|parastatal|permanent secretar|director[- ]general|deconcentration|anonymity|red[- ]?tape|administrative|efcc|icpc|code of conduct/i],
      ['elections', /elect(ion|ions|oral|orate|ed|ing)\b|political part(y|ies)|party system|\bvot(e|es|er|ers|ing)\b|suffrage|franchise|ballot|constituenc|gerrymander|pressure group|interest group|public opinion|propaganda|manifesto|by-?election|one[- ]party|two[- ]party|multi[- ]?party|\b(NPC|NPN|UPN|APC|PDP|ANPP|SDP|NRC|NEPU|GNPP|INEC|NEC|FEDECO|AD|APP|AG|PRP|NPP)\b|action group|people'?s congress|lobby|proportional representation|referendum|plebiscite|campaign|candidate/],
      ['arms', /legislat|(national|state) assembly|house of assembly|arms? of government|parliament|senat|house of representatives|\bbills?\b|judicia|\bcourts?\b|\bjudges?\b|chief justice|attorney|executive|cabinet|minister|president\b|prime minister|head of (state|government)|separation of powers|checks and balances|bicameral|unicameral|veto|impeach|filibuster|prorog|speaker|committee|statut|habeas corpus|injunction|law-?making/i],
      ['constitution', /constitution|presidential|parliamentary|unitary|federal|confedera|monarch|republic|system of government|form of government/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || (/democra|sovereign|power|authority|legitima|state\b|nation\b|citizen|rule of law|communis|socialis|capitalis|fascis|feudal|rights|politic|liberty|government is/i.test(wording) ? 'concepts' : pickTopic(this.rules, optionWording)) || 'concepts';
    },
  },
  crs: {
    name: 'Christian Religious Studies',
    sortOrder: 16,
    tidyLines: true,
    topics: {
      old: ['old-testament', 'Old Testament'],
      gospels: ['gospels', 'The Gospels'],
      acts: ['acts-epistles', 'Acts and the Epistles'],
      prophets: ['old-testament-prophets', 'Prophets of the Old Testament'],
    },
    // The first rule that matches wins.
    rules: [
      ['prophets', /\bamos\b|hosea|gomer|isaiah|jeremiah|ezekiel|\bjonah\b(?!.*(sign|pharisee))|nineveh|micah|habakkuk|zechariah (the prophet|prophes)|\bjoel\b|\bmalachi|haggai|obadiah|nahum|zephaniah|son of man, (stand|can)|dry bones|amaziah.*bethel/i],
      ['acts', /\bpaul\b|\bsaul of tarsus|barnabas|silas|timothy|titus|philemon|onesimus|epistle|corinth|galatia|ephes|philippi|coloss|thessalon|\bromans?\b(?!.*(soldier|centurion|governor))|early church|pentecost|stephen\b|cornelius|\bphilip\b.*(eunuch|samaria)|eunuch|ananias|sapphira|matthias|dorcas|tabitha|aeneas|antioch|macedonia|james (said|says|teach|advis|taught|admonish|emphas|warn)|according to (st\.? )?(james|peter)|peter (said|says|advis|admonish|urge|enjoin|exhort|teach|taught)|\bacts\b|apostles|gentile|jerusalem council|council (at|of|in) jerusalem|justif|speaking in tongues|spiritual gifts|gifts? of the (holy )?spirit|fruits? of the spirit|resurrection of the dead|second coming|agape|lydia|eutychus|felix|festus|agrippa|gallio|damascus|malta|aquila|priscilla|apollos|demetrius|bar-?jesus|elymas|rhoda|beautiful gate|gamaliel|christian(s|ity)? (should|are|must|living|were first)|civic responsib|new life in christ|seven (deacons|men)/i],
      ['gospels', /\bjesus\b|\bchrist\b|gospel|john the baptist|disciple|parable|beatitude|sermon on the mount|pharisee|sadducee|scribes|\bpilate|\bherod|\bjudas\b|mary\b|martha|lazarus|nicodemus|zacchaeus|samaritan|\bbaptis|crucif|resurrect|transfigur|temptation|\bmatthew|\bluke\b|according to (st\.? )?(mark|john)|mark's|galilee|capernaum|nazareth|calvary|golgotha|gethsemane|last supper|lord's supper|centurion|zechariah|elizabeth|simeon|anna\b|magi|wise men|son of man|kingdom of (god|heaven)|jairus|legion|cana\b|gadarene|gerasene|emmaus|simon (of cyrene|the leper|peter)|barabbas|caiaphas|leper|peter\b|good shepherd|blessed are/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      const old = /\babraham|\babram|\bisaac\b|\bjacob\b|\besau\b|joseph.*(egypt|pharaoh|potiphar|brothers)|\bmoses\b|\baaron\b|pharaoh|joshua|\bdavid\b|solomon|\bsaul\b|samuel|\beli\b|hannah|elijah|elisha|ahab|jezebel|naboth|gideon|deborah|samson|jeroboam|rehoboam|josiah|hezekiah|nehemiah|\bezra\b|daniel|shadrach|nebuchadnezzar|babylon|\bnoah\b|\badam\b|\beve\b|\bcain\b|\bruth\b|naomi|goliath|jericho|red sea|sinai|canaan|israelites|zerubbabel|judges/i;
      if (/\bpaul\b/i.test(wording)) return 'acts';
      if (/\bjesus\b|\bchrist\b/i.test(wording) && !/apostles|christian/i.test(wording)) return 'gospels';
      const prophet = this.rules[0][1].test(wording);
      if (prophet) return 'prophets';
      if (old.test(wording)) return 'old';
      return pickTopic(this.rules, wording) || (old.test(optionWording) ? 'old' : pickTopic(this.rules, optionWording)) || 'old';
    },
  },
  irs: {
    name: 'Islamic Religious Studies',
    sortOrder: 17,
    tidyLines: true,
    // In the 2002-2011 papers the source pasted its own explanation, in quotation
    // marks, after the correct option. It gave the answer away: cut it off.
    cleanOption(text, year) {
      if (year < 2002 || year > 2011) return text;
      return text.replace(/^([^"“”]*[^\s"“”(])\s*["“][\s\S]{6,}$/, '$1').replace(/\s*Ref: ?Q.*$/, '').trim();
    },
    topics: {
      quran: ['quran-hadith', "Qur'an and Hadith"],
      fiqh: ['tawhid-fiqh', 'Tawhid and Fiqh'],
      history: ['islamic-history', 'Islamic History'],
      sirah: ['sirah', 'Sirah (Life of the Prophet)'],
      muamalat: ['muamalat', "Mu'amalat: Family Law and Trade"],
      africa: ['islam-in-west-africa', 'Islam in Nigeria and West Africa'],
    },
    // The first rule that matches wins. Accents are stripped before matching.
    rules: [
      ['africa', /fodio|sokoto|\bmali\b|songhai|songhay|ghana|mansa|askia|askiya|timbuk|tumbuk|west africa|nigeria|borno|bornu|kanem|hausa|yoruba|ilorin|murabit|almoravid|maghili|sankore|kano\b|jihad of|el-?kanemi|al-?kanemi|futa|senegambia|africa|jihad leader|sunni ali|takrur|umme jilmi|humai/i],
      ['muamalat', /marriage|marri(ed|age)|nikah|divorce|talaq|khul|iddah|idda\b|mahr|sadaq\b|dowry|wife|wives|husband|polygam|inherit|heir|estate|riba\b|usury|interest|\btrade|trading|buying|selling|business|transaction|hoarding|ihtikar|mudarabah|musharakah|bay'?|waqf|bequest|wasiyy?ah|will of|custody|hadanah|lian\b|zihar|ila'?\b|suckling|foster|bait ?-?al|baitul|kharaj|jizyah|ushr|economic|bribe|contract/i],
      ['sirah', /prophet.{0,40}(born|birth|died|death|father|mother|uncle|grandfather|married|migrat|hijra|first revelation|farewell|young|nurse|foster|mission|makkah|mecca|early life)|muhammad.{0,30}(born|birth|father|mother|uncle|nurs)|hijrah|migration|abyssinia|aqabah|battle of|\bbadr|uhud|khandaq|ditch|hudaybi|conquest of makk|farewell|khadija|abu talib|halima|amina|abdul? muttalib|quraysh|jahiliyy?a|hira\b|ta'?if|ansar|muhajir|madinah|medina|boycott|elephant|tabuk|hunayn|pre-islamic|idol|bilal|night journey|isra\b|mi'?raj/i],
      ['sirah', /\bmakk(an|ah)s?\b.{0,30}(oppos|persecut|rejected)|muhammad.{0,25}(preach|appointed|contemplat)|year of (the )?(deputation|sorrow|elephant)|first revelation|cave|abu lahab|abu jahl|hamzah|treaty/i],
      ['history', /caliph|khalif|rashidun|qairawan|qayrawan|abu ?-?bakr|umar\b|uthman|\bali\b|umayyad|abbasid|shura\b|ridda|apostasy|civilisation|civilization|ibn sina|avicenna|al-?ghazali|ibn khaldun|ibn rushd|averroes|muslim scholar|scholar|baghdad|andalus|spain|medicine|mathematic|sufi|tariqah|qadiriyy|tijaniyy|shi'?a|khawarij|mu'?tazil/i],
      ['quran', /qur'? ?an|sura|\bayah?t?\b|verse|hadith|ahadith|sunnah of|revelation|revealed|tafsir|tajwid|bukhari|imam muslim|muwatta|nawawi|isnad|matn|sahih|musnad|sunan|rijal|tirmidhi|abu dawud|makki|madani|chapter|compil|mushaf|zayd|glorious book|recit|suwar|\bq\. ?\d|hafiz|abrogat|naskh/i],
      ['fiqh', /./],
    ],
    classify(wording, hasPassage, optionWording = '') {
      const plainer = (text) => text.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[‘’ʿʾ`]/g, "'");
      return pickTopic(this.rules, plainer(wording));
    },
  },
  history: {
    name: 'History',
    sortOrder: 27,
    tidyLines: true,
    topics: {
      early: ['nigeria-to-1800', 'The Nigeria Area up to 1800'],
      c19: ['nigeria-1800-1900', 'The Nigeria Area, 1800-1900'],
      colonial: ['nigeria-1900-1960', 'Nigeria, 1900-1960'],
      since: ['nigeria-since-1960', 'Nigeria since Independence'],
      westNorth: ['west-north-africa', 'West and North Africa since 1800'],
      eastSouth: ['east-south-africa', 'Eastern and Southern Africa since 1800'],
      nation: ['nation-building-africa', 'Nation-building and African Unity'],
    },
    // The first rule that matches wins.
    rules: [
      ['eastSouth', /\bzulu|shaka|mfecane|great trek|\bboers?\b|afrikaner|transvaal|orange free|\bnatal\b|apartheid|mandela|\banc\b|sharpeville|soweto|bantustan|south(ern)? africa|rhodesia|zimbabwe|zambia|malawi|mozambique|angola|namibia|lesotho|moshoeshoe|basotho|ndebele|mzilikazi|lobengula|botswana|swazi|ethiopia|menelik|tewodros|theodore|haile selass|adowa|adwa|eritrea|somali|kenya|mau ?mau|kenyatta|uganda|buganda|tangan|tanzania|nyerere|maji ?maji|zanzibar|sayyid|omani|swahili|rwanda|burundi|congo|lumumba|katanga|east(ern)? africa|central africa|madagascar|nyamwezi|mirambo/i],
      ['westNorth', /egypt|muhammad ali|mehemet|khedive|suez|nasser|sudan\b|mahdi|algeria|abd al|abdel|tunisia|morocco|libya|sanusi|gaddafi|maghrib|north africa|ghana|gold coast|asante|ashanti|fante|nkrumah|sierra leone|freetown|creole|liberia|gambia|senegal|senegambia|\bmali\b|samori|tokolor|al-?hajj umar|umar tall|masina|mandinka|dahomey|benin republic|\btogo|ivory coast|guinea|s[eé]kou|houphou|senghor|four communes|assimilation|french west|niger republic|upper volta|west africa(?!.*frontier)/i],
      ['nation', /\boau\b|african union|organi[sz]ation of african|ecowas|pan-?african|non-?align|neo-?colonial|regional (integration|co-?operation)|united nations|commonwealth of nations|african countries|african states|independent africa|\bafrica\b/i],
      ['since', /independen(ce|t nigeria) .{0,30}(1960|since|after)|after independence|first republic|second republic|third republic|fourth republic|military (rule|regime|government|coup)|\bcoup|ironsi|gowon|murtala|obasanjo|shagari|buhari|babangida|abacha|shonekan|abdulsalam|jonathan|yar.?adua|biafra|civil war|ojukwu|aburi|unification decree|census of 196|1964|1965|1966|1967|1970|1975|1979|1983|1993|1999|state creation|creation of (more )?states|\bnpn\b|\buno\b|ecomog|\bupn\b|\bnpp\b|\bsdp\b|\bnrc\b|udoji|indigeni[sz]ation|green revolution|operation feed|structural adjustment|abuja|mid-?west/i],
      ['colonial', /lugard|amalgamation|indirect rule|native (authority|authorities|court|administration)|warrant chief|clifford|richards|macpherson|lyttl?eton|nationalis|macaulay|\bnndp\b|\bnym\b|\bncnc\b|\bnpc\b|action group|azikiwe|awolowo|ahmadu bello|tafawa|enahoro|\baba (women|riot)|women.?s (riot|war)|constitution|colonial|decoloni|self-?government|general strike|trade union|world war|ex-?service|marketing board|railway|legislative council|regional government|willink|taxation|protectorate of (northern|southern)|satiru/i],
      ['c19', /jihad|fodio|sokoto caliphate|emirate|muhammad bello|abdullahi|el-?kan[ae]mi|shehu|gwandu|legitimate (trade|commerce)|palm oil|abolition|slave trade|missionar|christian|crowther|consul|beecroft|court of equity|ja ?ja|nana\b|ovonramwen|kosoko|akitoye|dosunmu|docemo|annexation|royal niger|goldie|berlin|kiriji|ekiti ?parapo|ibadan|ijaye|yoruba wars|egba|abeokuta|conquest|ovoramwen|punitive|nineteenth|19th|18[0-9][0-9]\b|partition|scramble|aro expedition|european (activit|trader|merchant)/i],
      ['early', /hausa|kanem|borno|bornu|oyo|alaafin|oyomesi|bashorun|\bife\b|oduduwa|oranmiyan|benin|\boba\b|igbo|\bnri\b|\baro\b|ibibio|efik|\bijaw|\bijo\b|delta|nupe|tsoede|jukun|kwararafa|igala|\btiv\b|idoma|ebira|\bnok\b|igbo-?ukwu|sayfawa|idris al|mai\b|queen amina|bayajidda|trans-?saharan|portug|forest zone|savanna|archaeolog|oral tradition|iron|terra|age grade|stateless|segmentary|centrali[sz]ed|eighteenth|seventeenth|sixteenth|fifteenth|islam/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'early';
    },
  },
  yoruba: {
    name: 'Yoruba',
    sortOrder: 22,
    tidyLines: true,
    topics: {
      ede: ['ede', 'Èdè (Language and Grammar)'],
      asa: ['asa', 'Àṣà (Culture)'],
      litireso: ['litireso', 'Lítíréṣọ̀ (Literature)'],
      iro: ['iro-ati-ohun', 'Ìró àti Ohùn (Sounds, Tones and Syllables)'],
      owe: ['owe-akanlo-ede', 'Òwe àti Àkànlò Èdè (Proverbs and Idioms)'],
      ewi: ['ewi-abalaye', 'Ewì Àbáláyé (Traditional Oral Poetry)'],
      ifoyemo: ['ifoyemo', 'Ìfòyemọ̀ (Comprehension)'],
    },
    // Some 2026 questions were typed in an old Yoruba font, where each letter
    // stands for another ("ôlöpàá" is "ọlọ́pàá"). The swap is fixed, so it can be undone.
    mend(text, row) {
      const oldFont = (row.id >= 79786 && row.id <= 79813) || (row.id >= 79879 && row.id <= 79884);
      const letters = { 'ô': 'ọ', 'ö': 'ọ́', 'õ': 'ọ̀', 'Ô': 'Ọ', 'Ö': 'Ọ́', 'Õ': 'Ọ̀', 'ç': 'ẹ', 'ë': 'ẹ́', 'ê': 'ẹ̀', 'Ç': 'Ẹ', 'Ë': 'Ẹ́', 'Ê': 'Ẹ̀', 'ÿ': 'ṣ', 'ß': 'Ṣ', 'þ': 'ń', 'ý': 'ń' };
      const out = oldFont ? decodeEntities(text).replace(/[ôöõÔÖÕçëêÇËÊÿßþý]/g, (letter) => letters[letter]).replace(/\bCwà\b/g, 'Ẹwà') : text;
      return out.replace(/ę/g, 'ẹ').replace(/Ę/g, 'Ẹ').replace(/ș/g, 'ṣ').replace(/Ș/g, 'Ṣ').replace(/o̧/g, 'ọ').replace(/O̧/g, 'Ọ').replace(/e̩/g, 'ẹ').replace(/o̩/g, 'ọ');
    },
    missingExtract: (wording) => wording.length < 260 && /ayọkà|àyọkà|ayoka|ìtàn (yìí|náà)|itan naa|ewì (yìí|náà)|àpilẹ̀kọ/i.test(wording),
    classify(wording, hasPassage) {
      const w = bare(wording);
      const ask = w.slice(-170);
      if (hasPassage || wording.length > 450) return 'ifoyemo';
      if (/ohun|iro\b|silebu|faweli|konsonanti|silabu|ipaje|aranmo/.test(ask) && !/ohun (ti|elo|to|wo)|gbolohun/.test(ask)) return 'iro';
      if (/\bowe\b|akanlo/.test(ask)) return 'owe';
      if (/ijala|\bewi\b|oriki|ekun iyawo|rara\b|ofo\b|ese ifa|iwi\b|egungun|esa\b|orin\b/.test(ask)) return 'ewi';
      if (/\biwe\b|eré|\bere\b(?! idaraya)|itan|onkowe|akewi|aroso|alo\b|litireso/.test(ask)) return 'litireso';
      if (/gbolohun|oro[- ]oruko|\boro\b|apola|ise oro|itumo|kikun|leta|akoto|aroko|\bede\b|arop|afomo|\bise\b.*\boro/.test(ask)) return 'ede';
      return 'asa';
    },
  },
  igbo: {
    name: 'Igbo',
    sortOrder: 28,
    tidyLines: true,
    topics: {
      aghota: ['aghotaazaa', 'Aghọtaazaa (Comprehension)'],
      uto: ['utoasusu', 'Ụtọasụsụ (Language and Grammar)'],
      okwu: ['okwu-na-ntughari', 'Okwu na Ntụgharị (Vocabulary and Translation)'],
      onu: ['onuogugu', 'Ọnụọgụgụ (Numbers)'],
      ede: ['edemede-mkparitauka', 'Edemede na Mkparịtaụka (Writing and Conversation)'],
      agu: ['agumagu', 'Agụmagụ (Literature)'],
      ome: ['omenala', 'Omenala (Culture)'],
    },
    // Letters the source typed with a look-alike that Igbo does not use.
    mend: (text) => decodeEntities(text).replace(/[\u200b\ufeff]/g, '').replace(/[įǐ]|i̱/g, 'ị').replace(/[Įǃ]|I̱/g, 'Ị').replace(/ų|u̱/g, 'ụ').replace(/Ų|U̱/g, 'Ụ').replace(/o̱/g, 'ọ').replace(/O̱/g, 'Ọ'),
    missingExtract: (wording) => wording.length < 260 && /mkpar[iị]ta ?[uụ]ka a\b|ak[uụ]k[oọ] a\b|edemede a\b|Zaa aj[uụ]j[uụ]( nd[iị])? a\b|\b(Adiele|Adaugo|Tunde|Uchechi|Nnedi|Nneamaka|Akuọma|Aminu|Chisom|Adaeze)\b/i.test(wording),
    classify(wording, hasPassage, optionWording = '') {
      const w = bare(wording);
      const all = `${w} ${bare(optionWording)}`;
      if (hasPassage || wording.length > 350) return 'aghota';
      if (/\d|onuogugu|\bnari\b|\bpuku\b|\biri\b|otu n'ime/.test(w) && !/mkpuruedemede|alphabet|udaume|mgbochiume|letters/.test(w)) return 'onu';
      if (/obidiya|ukwa ruo|onye dere|ifo\b|\babu\b|egwuregwu|agumagu|\bilu\b|akuko ifo|odee|emume egwu|folk|poem|novel|onye edemede/.test(w)) return 'agu';
      if (/omenala|ofo\b|\boji\b|igwe\b|mmanwu|masquerade|alumdi|alusi|chi\b.*igbo|steeti|\bstate\b|isi obodo|ego a na-eji|nso ala|ahia igbo|ubochi ahia|\beke\b|ozo\b|iri ji|new yam|nsupe|agbamakwukwo|igba nkwu|festival|obodo/.test(w)) return 'ome';
      if (/greet|aha m|kedu maka|\bgi\?|\bunu\?|anyi\?|mkparita|edemede|leta|essay|akara edemede|dere nke oma/.test(w)) return 'ede';
      if (/ngwaa|nnochiaha|pronoun|\bnoun|\bverb\b|adverb|adjective|conjunction|underlined|udaume|mgbochiume|vowel|consonant|alphabet|mkpuruokwu|mkpuruedemede|ahiriokwu|udi okwu|okwu oge|udaa|\boge\b|sentence|izugbe|olundi|\bkp\b|okwu ajuju|bu aha\b|negosi|okwu na-/.test(w)) return 'uto';
      return /^[\x00-\x7F]*$/.test(optionWording) && /english|bekee/.test(all) ? 'okwu' : 'okwu';
    },
  },
  hausa: {
    name: 'Hausa',
    sortOrder: 29,
    tidyLines: true,
    topics: {
      fahimta: ['auna-fahimta', 'Auna Fahimta (Comprehension)'],
      nahawu: ['nahawu', 'Nahawu (Grammar)'],
      sauti: ['ilimin-sauti', 'Ilimin Sauti (Sounds)'],
      kalmomi: ['kalmomi-fassara', 'Kalmomi da Fassara (Vocabulary and Translation)'],
      inshai: ['inshai', "Insha'i (Essays and Letters)"],
      adabi: ['adabi', 'Adabi (Literature)'],
      aladu: ['aladu', "Al'adu (Culture)"],
    },
    mend: (text) => decodeEntities(text).replace(/ď/g, 'ɗ').replace(/\*\s*([^*<]+?)\s*\*/g, '"$1"'),
    missingExtract: (wording) => /\((almost |again |the )?(same|identical|similar)\b[^)]*passage/i.test(wording) || /(\.\.\.i){3}/.test(wording)
      || (wording.length < 260 && /\bDamukowa\b|\bAliyu ke ganin|wannan (labari|rubutu|makala)\b|wadannan labarai|ja (wa )?layi|tambaya ta \d/i.test(wording)),
    classify(wording, hasPassage, optionWording = '') {
      const w = wording.toLowerCase();
      if (hasPassage || wording.length > 350) return 'fahimta';
      if (/insha|wasi[kƙ]a|adireshi|jawabi|sakin layi|muhawara/.test(w)) return 'inshai';
      if (/wane ba[kƙ]i|ba[kƙ]in harafi|ba[kƙ]ake|bahanke|wasali|furuci|sauti|haruffa|\/[a-z]\//.test(`${w} ${/wane ba/.test(w) ? optionWording : ''}`)) return 'sauti';
      if (/adabi|tatsuniya|\bwa[kƙ]a\b|karin magana|littafi(n)?\b.*\*|ruwan bagaja|magana jari|marubuci|jigo|almara|wasan kwaikwayo|zube|kirari|zambo|habaici|in da so|gandoki|shaihu umar|labarin/.test(w)) return 'adabi';
      if (/sarauta|sarki|aure|suna\b.*(ranar|haihuwa)|bikin|al'ada|sana'|gargajiya|hausawa|ajami|[kƙ]ira\b|tufafi|abincin|harsuna|zaman/.test(w) && !/jimla|kalma/.test(w)) return 'aladu';
      if (/fassar|translate|ma'ana|kishiya|yana nufin|na nufin me|kusa da|[a-z]+ (is|are|was|the|to) /.test(w) && !/nahawu/.test(w)) return 'kalmomi';
      return 'nahawu';
    },
  },
  french: {
    name: 'French',
    sortOrder: 23,
    tidyLines: true,
    topics: {
      grammar: ['grammar', 'Grammaire (Grammar)'],
      vocabulary: ['vocabulary', 'Vocabulaire (Vocabulary)'],
      culture: ['culture', 'Culture and Usage'],
      verbs: ['verbs', 'Conjugaison (Verbs and Tenses)'],
      comprehension: ['comprehension', 'Compréhension écrite (Reading Comprehension)'],
      sounds: ['sounds', 'Phonétique (Sounds)'],
      books: ['set-books', 'Œuvres au programme (Set Books)'],
    },
    mend: (text) => text.replace(/\\(\s*(<\/p>)?\s*)$/, '$1'),
    classify(wording, hasPassage, optionWording = '', bookTitle = '', hasImage = false) {
      const w = wording.toLowerCase();
      if (hasPassage || hasImage || wording.length > 350) return 'comprehension';
      if (/chaque cho(se|es) en|el-?hadji|mariama|zénabou|set book/.test(w)) return 'books';
      if (/\bson\b.*\/|\/[a-zéɛɔøœʒʃɲ~]+\/|pronon|liai?son|lecture normale|rime|syllabe|phon[ée]ti/.test(w)) return 'sounds';
      if (/capitale|francophon|france\b|français(e)? (est|contient)|drapeau|président|fête nationale|monument|paris|proverbe|pays|langue officielle|on dit|saluer|salutation|togo|bénin|sénégal|canada|organisation internationale|genre littéraire|repas|noël/.test(w)) return 'culture';
      if (/conjug|temps|verbe|futur|passé|présent|imparfait|subjonctif|conditionnel|infinitif|participe|impératif|\([a-zéèêîôû' -]+(er|ir|re|oir)\)/.test(w)) return 'verbs';
      const options = optionWording.toLowerCase().split(' / ').map((option) => option.trim().replace(/[.']$/, ''));
      if (options.filter((option) => /(ons|ez|ent|ont|ais|ait|ai|as|va|vont|été|ée|ées|és)$/.test(option) && !/ (le|la|les|de|du) /.test(option)).length >= 3) return 'verbs';
      if (options.filter((option) => option.length <= 7 && /^(le|la|les|l|un|une|des|du|de|d'un|d'une|d'en|de la|de l|au|aux|à|à la|en|y|ce|cet|cette|ces|mon|ma|mes|ton|ta|tes|son|sa|ses|leur|leurs|lui|eux|elle|elles|nous|vous|se|me|te|qui|que|quoi|dont|où|par|pour|dans|sur|sous|avec|et|ou|mais|donc|chez|sans|depuis|pendant|comme|plus|moins|quel|quelle|quels|quelles|celui|celle|ceux|nos|vos|notre|votre)$/.test(option)).length >= 2) return 'grammar';
      if (/pluriel|féminin|masculin|pronom|article|adjectif|adverbe|préposition|négati|comparatif|superlatif|remplac|phrase|un :?$|le mot/.test(w)) return 'grammar';
      return 'vocabulary';
    },
  },
  arabic: {
    name: 'Arabic',
    sortOrder: 30,
    tidyLines: true,
    topics: {
      fahm: ['comprehension', 'الفهم (Comprehension)'],
      nahw: ['grammar', 'النحو والصرف (Grammar)'],
      tarjama: ['translation-vocabulary', 'الترجمة والمفردات (Translation and Vocabulary)'],
      adab: ['literature', 'الأدب (Literature)'],
      insha: ['composition', 'الإنشاء (Composition and Expression)'],
      thaqafa: ['culture', 'الثقافة الإسلامية (Islamic Culture)'],
    },
    // The source was scanned by a program that read ث as ت and used a few
    // Persian letters. Only words that can be nothing else are put back.
    mend(text) {
      const words = [['التمينة', 'الثمينة'], ['تمين', 'ثمين'], ['تلاتي', 'ثلاثي'], ['النتر', 'النثر'], ['عتمان', 'عثمان'], ['تؤتر', 'تؤثر'],
        ['المأتورة', 'المأثورة'], ['تانوي', 'ثانوي'], ['تابت', 'ثابت'], ['بتمن', 'بثمن'], ['تروة', 'ثروة'], ['المتابرة', 'المثابرة'], ['الحداتية', 'الحداثية'],
        ['تم شرح', 'ثم شرح'], ['تم عادوا .إلى', 'ثم عادوا إلى'], ['تحت على', 'تحث على'], ['استقادوه', 'استفادوه'], ['ابن المتفع', 'ابن المقفع'], ['ابن المقفح', 'ابن المقفع'],
        ['يسجّع', 'يشجّع'], ['مهنبة', 'مهذبة'], ['لا تكنب', 'لا تكذب'], ['نقيطٌ', 'نشيطٌ'], ['الدرم', 'الدرس'], ['غدًّا', 'غدًا'], ['محمدٌّ', 'محمدٌ'], ['الدرسّ', 'الدرسَ'], ['بما .دون', 'بما دون'],
        ['below. .العقل زينة"', 'below. "العقل زينة"'], ['below. الوقت كالسيف', 'below. "الوقت كالسيف']];
      let out = decodeEntities(text.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      out = out.replace(/ی(?![؀-ۿ])/g, 'ى').replace(/ی/g, 'ي').replace(/ک/g, 'ك').replace(/ۀ/g, 'ة');
      for (const [from, to] of words) out = out.split(from).join(to);
      out = out.replace(/([\u0600-\u06ff"]) \.(?=[\u0600-\u06ff])/g, '$1. ');
      // The passage, then the question, each on its own line.
      out = out.replace(/(below\.|follow:) (?=["\u0600-\u06ff])/, '$1<br>').replace(/(لتحقيق الأهداف|المجد والكرامة|تلك الزيارة) /, '$1.<br>');
      // Full stops and colons the source shows at the wrong end of the line.
      return out.replace(/^([.:])\s*(?=[؀-ۿ])(.*?)$/, '$2$1').replace(/\s+[(O]$/, '').replace(/؟\.$/, '؟');
    },
    classify(wording, hasPassage) {
      const w = wording.replace(/[ً-ْ]/g, '');
      if (hasPassage || wording.length > 260) return 'fahm';
      if (/Translate|ترجم|معنى|مرادف|ضد كلمة|تعني/i.test(w)) return 'tarjama';
      if (/كتابة|إنشائي|وصف رحلة|المقال|للتحية|الاستئذان|المساعدة|ماذا تقول/.test(w)) return 'insha';
      if (/الشاعر|شعراء|الشعر|الأدب|أدب|مؤلف|الكاتب|كتاب البخلاء|المدرسة التي|رسالة الغفران|فن أدبي/.test(w)) return 'adab';
      if (/الإسلام|القرآن|النبي|مكة|الخلفاء|آية|من آمن/.test(w)) return 'thaqafa';
      return 'nahw';
    },
  },
  music: {
    name: 'Music',
    sortOrder: 24,
    tidyLines: true,
    topics: {
      rudiments: ['rudiments', 'Rudiments of Music'],
      harmony: ['harmony', 'Harmony and Keys'],
      history: ['music-history', 'History of Western Music'],
      african: ['african-music', 'African Music'],
      terms: ['musical-terms', 'Musical Terms, Signs and Ornaments'],
      form: ['form-and-analysis', 'Form and Analysis'],
      instruments: ['orchestral-instruments', 'Instruments of the Orchestra'],
    },
    // The first rule that matches wins.
    rules: [
      ['african', /africa|nigeria|ghana|yoruba|igbo|hausa|tiv\b|ibibio|efik|benin|masquerade|mesquerade|griot|senegambia|highlife|juju|fuji|apala|sakara|waka|afro|fela|\bkwaa|umoja|shata|goge|kalangu|talking drum|dundun|bata\b|gangan|ogene|ekwe|udu\b|traditional|folk|song entit?led|hit song|popular (music|song)|reggae|jazz|blues|hip ?hop|highlife|album|band leader|sowande|akin euba|bankole|ekwueme|phillips|calypso|onyeka|sunny ade|osadebe|e\.? ?t\.? ?mensah|idiophone|membranophone|chordophone|aerophone/i],
      ['harmony', /triad|chord|cadence|key of|interval|inversion|modulat|tonic|dominant|mediant|relative (minor|major)|key signature|scale|harmon|alto|tenor|motion|transpos|leading note|seventh|parallel fifth/i],
      ['form', /\bform\b|binary|ternary|rondo|sonata|fugue|allemande|suite\b|opera\b|oratorio|cantata|symphony|concerto|theme and|dance in|minuet|strophic|recitative|aria\b/i],
      ['instruments', /instrument|violin|viola|cello|double bass|quartet|flute|oboe|clarinet|bassoon|trumpet|trombone|\bhorn|tuba|timpani|percussion|woodwind|brass|strings?\b|piano\b(?!.*(term|means))|orchestra/i],
      ['history', /period|baroque|renaissance|romantic|classical|medieval|ars nova|composer|composed by|born|bach|handel|mozart|haydn|beethoven|chopin|schubert|palestrina|plainsong|century|twentieth|atonal/i],
      ['terms', /means\b|italian|term\b|sign\b|ornament|trill|turn\b|mordent|appoggiatura|tempo|allegro|andante|dynamics|abbreviat|staccato|legato|pizzicato|crescendo/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || (/key|major|minor|triad/i.test(optionWording) ? 'harmony' : 'rudiments');
    },
  },
  'fine-arts': {
    name: 'Fine Arts',
    sortOrder: 31,
    tidyLines: true,
    topics: {
      elements: ['elements-principles', 'Elements and Principles of Art'],
      drawing: ['drawing-painting', 'Drawing and Painting'],
      sculpture: ['sculpture-ceramics', 'Sculpture and Ceramics'],
      design: ['graphics-textiles-crafts', 'Graphics, Textiles and Crafts'],
      african: ['nigerian-african-art', 'Nigerian and African Art'],
      world: ['world-art-history', 'World Art History'],
      general: ['art-appreciation', 'Art Appreciation and Careers'],
    },
    // The first rule that matches wins.
    rules: [
      ['general', /appreciat|performing art|ephemeral|career|art critic|fine art and applied/i],
      ['african', /nigeria|africa|\bnok\b|\bife\b|benin|igbo-?ukwu|esie|tsoede|owo\b|yoruba|igbo|hausa|uli\b|mbari|zaria|enwonwu|onabolu|grillo|onobrakpeya|fakeye|uche okeke|ekeada|aina|okeke|osogbo|oshogbo|festival|gelede|masquerade|mask|akwanshi|ikom|festac|terracotta|kano|bida|national museum|jimoh|wenger|yusuf/i],
      ['world', /egypt|greek|greece|roman|renaissance|impression|cubis|surreal|express?ionis|baroque|gothic|prehistoric|cave|leonardo|michelangelo|picasso|van gogh|mona lisa|medieval|byzantine|pop art|movement(s)? in art|romantic|fauv|dada|mesopotam|pyramid|sphinx|modern art/i],
      ['sculpture', /sculpt|carv|model+ing|casting|cast\b|armature|clay|potter|ceramic|kiln|glaz|bisque|firing|relief|lost[- ]wax|cire|mould|chisel|bronze|three-dimensional|3-?d\b|papier/i],
      ['design', /textile|fabric|dye|batik|tie[- ]and|tie-dye|weav|loom|print|lino|screen|poster|lettering|typograph|calligraph|logo|graphic|packag|advert|layout|leather|basket|bead|jewel|mosaic|collage|tattoo|tatoo|embroid|computer|photo|stencil|illustrat/i],
      ['elements', /element|principle|colou?r|hue|tint|shade\b|tone|value|texture|balance|symmetr|harmony|unity|rhythm|emphasis|contrast|proportion|line\b|lines\b|shape|form\b|space|variety|domina|analogous|warm|visual/i],
      ['drawing', /draw|paint|perspective|eye level|horizon|vanishing|still[- ]life|portrait|landscape|sketch|charcoal|pencil|pastel|canvas|easel|palette|brush|composition|foreshorten|figure|hatching|shading|mural|fresco|medium|gouache|crayon/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'general';
    },
  },
  economics: {
    name: 'Economics',
    sortOrder: 10,
    tidyLines: true,
    topics: {
      concepts: ['basic-concepts', 'Basic Concepts'],
      consumer: ['consumer-behaviour', 'Consumer Behaviour and Utility'],
      demand: ['demand-supply', 'Demand, Supply and Price'],
      growth: ['development', 'National Income and Development'],
      inflation: ['inflation-unemployment', 'Inflation and Unemployment'],
      trade: ['international-trade', 'International Trade'],
      markets: ['market-structures', 'Market Structures'],
      money: ['money-banking', 'Money and Banking'],
      nigeria: ['nigerian-economy', 'Agriculture, Industry and Petroleum in Nigeria'],
      population: ['population-labour', 'Population and Labour'],
      production: ['production', 'Production and Costs'],
      finance: ['public-finance', 'Public Finance'],
    },
    // The first rule that matches wins.
    rules: [
      ['trade', /international trade|foreign trade|terms of trade|balance of (trade|payment)|comparative (cost|advantage)|absolute (cost )?advantage|\bimports?\b|\bexports?\b|\bimporting|\bexporting|tariff|quota\b|devalu|exchange rate|foreign exchange|exchange control|ECOWAS|\bW\.?T\.?O\b|\bGATT\b|\bOPEC\b|\bIMF\b|international monetary|world bank|I\.?B\.?R\.?D|african development bank|\bADB\b|dumping|customs union|common market|free trade|economic integration|economic community|AGOA|trade liberali[sz]|entrepot|protectionis|infant industr|visible and invisible|invisible trade|economic commission for/i],
      ['inflation', /inflation|unemploy|deflation|reflation|stagflation|full employment|price (index|indices)|cost of living|general (price )?level of prices|general price level|demand[- ]pull|cost[- ]push/i],
      ['finance', /\btax(es|ation|ed|payer|able)?\b|public (finance|expenditure|debt|revenue|sector borrow)|\bbudget\b(?! line)|fiscal|government (revenue|expenditure|spend)|revenue allocation|national debt|excise|custom duties|customs dut|\bV\.?A\.?T\b|recurrent|capital expenditure|deficit financ|subsid(y|ies)|derivation principle|sources of revenue/i],
      ['money', /money|\bbanks?\b|banking|cheque|legal tender|monetary|barter|liquidity|credit creation|cash ratio|reserve (ratio|requirement)|bank rate|open market operation|treasury bill|stock exchange|capital market|discount house|currency|naira note|overdraft|\bloans?\b|interest rate|rate of interest|financial (institution|intermedi|system)|collateral|insurance compan|\bshares\b.*stock exchange|NDIC|commercial paper|certificate of deposit/i],
      ['population', /populat|census|birth rate|death rate|migration|malthus|demograph|labou?r (force|union|market|mobility|turnover)|mobility of labou?r|trade union|\bwages?\b|collective bargain|strike\b|picket|efficiency of labou?r|supply of labou?r|demand for labou?r|working (population|force)|life expectancy|dependency ratio|density|ageing|closed shop|family planning|lock-?out|work-to-rule/i],
      ['growth', /national income|gross (national|domestic)|\bG\.?[ND]\.?P\b|\bN\.?N\.?P\b|\bN\.?D\.?P\b|per capita|standard of living|economic (growth|development)|development plan|planning|developing (countr|econom|nation)|under-?develop|less developed|developed (countr|nation)|multiplier|marginal propensity|propensity to (consume|save)|trade cycle|vicious cycle|poverty|income (distribution|inequality)|lorenz|capital formation|circular flow|disposable income|human development|autonomous (investment|consumption)|aggregate (demand|supply|expenditure)|savings? and investment|investment and saving|national (output|product)|value added|equilibrium level of (national )?income|perspective plan|accelerator|(consumption|saving)s? function|Keynes/i],
      ['nigeria', /nigeria|petroleum|crude oil|\boil (sector|boom|industry)|groundnut|cocoa|\bNNPC\b|\bNEEDS\b|\bSAP\b|structural adjustment|indigeni[sz]ation|green revolution|privati[sz]|commerciali[sz]|marketing board|agricult|farm(er|ing|ers)|land tenure|cash crop|food crop|rural|mining|locali[sz]ation|location of (industr|a firm)|industrial(i[sz]|\s+(estate|development|location|sector))|manufacturing|import substitution|export promotion|cottage|co-?operative|public (corporation|enterprise|utilit)|joint[- ]stock|limited liability|sole propriet|partnership|public limited|private limited|business (organi|unit|enterprise)|debenture|shareholder|ordinary shares|preference shares|board of directors|wholesal|retail|middlem[ae]n|distributi(on|ve) (of goods|trade|channel)|channel of distribution/i],
      ['consumer', /utility|indifference|budget line|consumer'?s? (surplus|equilibrium|behaviou?r|satisf)|marginal rate of substitution|rational consumer|income effect|substitution effect|paradox of value|diamond|water and/i],
      ['markets', /perfect(ly)? (competit|compi|market)|imperfect|monopol|oligopol|duopol|price (maker|taker|discrimination|leader)|market structure|cartel|product differentiat|abnormal profit|super-?normal|normal profit|profit maximi[sz]|maximi[sz]\w* (its )?profit|break[- ]?even|shut[- ]?down|excess capacity|kinked|free entry|selling cost|advertis/i],
      ['demand', /\bdemand|\bsuppl(y|ied|ies|ier)\b|elastic|equilibrium (price|quantity)|price (control|mechanism|legislation|ceiling|floor|system)|minimum price|maximum price|substitutes?\b|complement|giffen|inferior good|veblen|ceteris paribus|market price|shortage|surplus|rationing|hoard|price (of|rises|falls|increases|changes)|normal good/i],
      ['production', /\bcosts?\b|marginal (product|revenue|physical)|average (product|revenue)|total (product|revenue|physical)|factors? of production|returns to scale|diminishing returns|variable proportion|economies of scale|diseconom|division of labou?r|speciali[sz]|entrepreneur|\brent\b|quasi|isoquant|isocost|production|producer|output|\bland\b|capital\b|firm|\bplant\b|inputs?\b|integration|merger|\bprofit/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      if (/opportunity cost|scale of preference|production possibilit|\bscarcity|scarce|economic (system|problem|goods?)|free goods?|(mixed|planned|command|capitalist|socialist|market|free enterprise|centrally) econom|capitalis|socialis|positive (economics|statement)|normative|definition of economics|economics is|study of economics|why (do we )?study|\bwants\b|basic (economic )?problem|(pie|bar) chart|histogram|\bmean\b|\bmedian\b|\bmode\b(?! of)|standard deviation|frequency|arithmetic mean/i.test(wording)) return 'concepts';
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'concepts';
    },
  },
  commerce: {
    name: 'Commerce',
    sortOrder: 12,
    tidyLines: true,
    topics: {
      trade: ['trade', 'Home and Foreign Trade'],
      business: ['business-organisations', 'Business Organisations'],
      aids: ['aids-to-trade', 'Aids to Trade'],
      insurance: ['insurance', 'Insurance'],
      documents: ['documents', 'Business Documents'],
      ecommerce: ['e-commerce', 'E-Commerce'],
      production: ['occupations-production', 'Occupations and Production'],
      money: ['money-banking-finance', 'Money, Banking and Finance'],
      marketing: ['advertising-marketing', 'Advertising and Marketing'],
      management: ['management-consumer-protection', 'Business Management and Consumer Protection'],
    },
    // The first rule that matches wins.
    rules: [
      ['ecommerce', /e-?commerce|computer|internet|\bwebsite|online|e-?mail|software|hardware|\bICT\b|information technology|electronic (data|fund|transact|business|payment)|data processing|modem|intranet|\bATM\b|automated teller/i],
      ['insurance', /insur|premium(?! bond)|indemnity|uberrim|utmost good faith|subrogation|underwrit(?!ing (of )?shares)|actuar|\bpolicy holder|average adjuster|fidelity|jettison|annuity|proximate cause|reinsur/i],
      ['documents', /invoice|bill of lading|delivery note|consignment note|advice note|debit note|credit note|\bquotation|\bindent\b|certificate of origin|statement of account|receipt\b|\bwaybill|letter of (credit|inquiry|enquiry)|inquiry|enquiry|price list|catalogue|\bC\.?O\.?D\b|\bC\.?W\.?O\b|\bF\.?O\.?B\b|\bC\.?I\.?F\b|\bE\.? ?& ?O\.? ?E\b|\bE\.?O\.?E\b|ship'?s manifest|charter party|trade discount|cash discount|quantity discount|purchase order|order form|proforma|pro-forma|terms of payment/i],
      ['marketing', /advert|goodwill for its|market(ing)? (research|segment|mix|concept)|\bmarketing\b(?! board)|sales promotion|promot(e|ion|ional) (of )?(sales|mix|tool)?|public relation|publicity|personal selling|brand|packag|after-?sales|salesman|window display|4ps|four ps|product life|merchandis|trade fair|exhibition|customer service/i],
      ['money', /\bbanks?\b|banking|cheque|money|legal tender|barter|\bloans?\b|overdraft|\bcredit (sale|facilit|card|creation|transact|purchase|buyer)|hire[- ]purchase|deferred payment|bill(s)? of exchange|promissory|stock exchange|capital market|securit(y|ies)\b(?! guard)|broker|jobber|\bbulls?\b|\bbears?\b|\bstag\b|\bshares?\b|debenture|\bcapital\b|dividend|working capital|current (asset|liabilit|ratio)|turnover|gross profit|net profit|mark-?up|rate of (stock|return)|balance sheet|financ|unit trust|treasury bill|discount house|\binterest\b|quoted|\bprofit\b|liquid/i],
      ['aids', /transport|warehous|communicat|post office|postal|\bpost\b|NIPOST|telegram|telephone|telex|courier|\bport\b|seaport|\bports\b|airport|shipping|\bship\b|\bships\b|liner|tramp|pipeline|\brail(way)?|\broad\b|\bair\b|freight|containeri[sz]|aids? to trade|auxiliar(y|ies) to|bonded|cargo|parcel|poste restante|aviation|haulage|vehicle|canal|customs? (and excise )?authorit/i],
      ['trade', /retail|wholesal|middlem[ae]n|import|export|foreign trade|international trade|home trade|internal trade|external trade|visible|invisible|balance of (trade|payment)|terms of trade|entrepot|tariff|quota|embargo|customs|excise|dut(y|ies)\b|\bshops?\b|supermarket|department(al)? store|chain store|multiple (shop|store)|hypermarket|mail order|vending|hawk|itinerant|peddl|self-?service|distribut|\btrad(e|er|ers|ing)\b|comparative|exchange rate|del credere|factor\b(?!s)|agent|ECOWAS|export promotion|stock level|buyer|market\b/i],
      ['business', /sole (trader|propriet)|partner|public (limited|liability|corporation|enterprise|compan)|private (limited|compan|enterprise)|joint[- ]stock|limited (liability|compan)|co-?operative|compan(y|ies)\b|memorandum|articles? of association|prospectus|holding compan|subsidiar|amalgamat|merger|merge|integration|cartel|consortium|trust\b|chamber of commerce|trade association|privati[sz]|commerciali[sz]|nationali[sz]|indigeni[sz]|shareholder|director|annual general|certificate of (incorporation|trading)|liquidat|bankrupt|dissolution|dissol|winding up|business (organi|unit|ownership|enterprise)|statutory corporation|multinational|credit union|thrift|parastatal|registrar|proprietor|corporation|statutory/i],
      ['management', /management|manag(er|ing)|consumer(ism| protection| association|s')?|contract|offer and|\boffer\b|sale of goods|agency|standards organi|\bSON\b|NAFDAC|trade ?mark|patent|copyright|weights and measures|price control|hire purchase act|trade description|food and drug|plan(ning)?\b|organi[sz](ing|ation(al)? (chart|structure|principle))|controlling|staffing|delegat|span of control|unity of command|authority|responsibilit|line and staff|functional|line organi|motivat|leadership|department|personnel|recruit|social responsib|environment|pollut|ethic|regulat|legislation|\blaw\b|\bact\b|human (resource|relation)|co-?ordinat|chain of command/i],
      ['production', /production|produc(e|er|t|ts)\b|occupation|industr|extract|manufactur|construct|\bdirect services|indirect|division of labou?r|speciali[sz]|factors? of|entrepreneur|\bland\b|labou?r|commerce\b|utility|tertiary|primary|secondary|mass production|services?\b|farm|mining|wants/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'trade';
    },
  },
  'financial-accounting': {
    name: 'Financial Accounting',
    sortOrder: 13,
    tidyLines: true,
    accounts: true,
    topics: {
      bookkeeping: ['bookkeeping', 'Bookkeeping and Double Entry'],
      trial: ['trial-balance', 'Trial Balance and Errors'],
      final: ['final-accounts', 'Final Accounts'],
      depreciation: ['depreciation', 'Depreciation'],
      bank: ['bank-reconciliation', 'Bank Reconciliation'],
      concepts: ['accounting-concepts', 'Accounting Concepts'],
      cash: ['cash-book-petty-cash', 'Cash Book and Petty Cash'],
      control: ['control-incomplete-records', 'Control Accounts and Incomplete Records'],
      partnership: ['partnership-company', 'Partnership and Company Accounts'],
      public: ['not-for-profit-public-sector', 'Not-for-Profit and Public Sector Accounting'],
    },
    // The first rule that matches wins.
    rules: [
      ['bank', /bank reconcil|reconciliation|bank statement|unpresented|uncredited|dishonou?red|standing order|bank charges|adjusted cash ?book/i],
      ['cash', /cash ?book|petty cash|imprest|contra entr|discount column|three column|two column|\bfloat\b/i],
      ['public', /government|public sector|consolidated (revenue )?fund|development fund|recurrent|capital expenditure (is|in) the public|accountant[- ]general|auditor[- ]general|\bvotes? book|\bvote\b|warrant|treasury|ministr|local council|receipts? and payments?|income and expenditure|subscription|\bclubs?\b|not[- ]for[- ]profit|non[- ]profit|accumulated fund|\bsociet(y|ies)\b|life member|donation|virement|budget|federation account|contingenc(y|ies) fund|members/i],
      ['partnership', /partner|goodwill|\bshares?\b|debenture|dividend|compan(y|ies)\b|amalgamat|purchase of business|acquisition|acquired|vendor|appropriation|revaluation|realisation|realization|garner|issued|allot|forfeit|premium|underwrit|authori[sz]ed capital|ratio|profit sharing|current account|conversion|shareholder|prospectus|dissolution|liquidat|share capital/i],
      ['depreciation', /depreciat|straight line|reducing balance|diminishing balance|scrap value|residual value|salvage|disposal of|useful life|amorti[sz]|deplet|sum[- ]of[- ]the/i],
      ['control', /control account|sales ledger control|purchases ledger control|incomplete records|single entry|statement of affairs|self[- ]balancing|total debtors|total creditors|opening capital|missing figure|conversion of single/i],
      ['trial', /trial balance|suspense|error of|errors? (of|that|which|in)|\berrors?\b|compensating|complete reversal|omission|commission error|casting/i],
      ['concepts', /concept|convention|principle|accrual|going concern|consisten|prudence|conservatism|materiality|entity|matching|money measurement|reali[sz]ation concept|users? of accounting|accounting (is|information|standard|equation|report|process|period)|\bGAAP\b|\bSAS\b|\bIFRS\b|statement of accounting|book-?keeping (is|and)|accountant|historical cost|accounting equation/i],
      ['final', /manufactur|prime cost|factory|work[- ]in[- ]progress|cost of (goods|production|raw)|gross profit|net profit|trading account|profit and loss|profit or loss|balance sheet|financial position|income statement|final account|closing stock|opening stock|\bstock\b|inventory|current (asset|liabilit)|fixed asset|working capital|capital expenditure|revenue expenditure|mark-?up|margin|provision|bad debt|doubtful|prepa(id|yment)|accrued|turnover|carriage|\bFIFO\b|\bLIFO\b|simple average|weighted average|branch|department|head office|consignment|joint venture|hire purchase|contract account|drawings|\bcapital\b|overhead|liabilit|\bprofit\b/i],
      ['bookkeeping', /ledger|journal|double entry|debit|credit|voucher|invoice|day ?book|source document|posting|subsidiary book|book of original|nominal|personal account|real account|returns (inward|outward)|trade discount|folio|entry|\baccounts?\b|\bsales\b|purchases|computer|software|data/i],
    ],
    classify(wording, hasPassage, optionWording = '') {
      return pickTopic(this.rules, wording) || pickTopic(this.rules, optionWording) || 'bookkeeping';
    },
  },
};

// For subjects sorted by keyword: the key of the first [key, pattern] rule
// whose pattern matches the text, or null when none does.
// Lower case without tone marks or underdots, for matching Nigerian-language words.
const bare = (text) => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

function pickTopic(rules, text) {
  const found = rules.find(([, pattern]) => pattern.test(text));
  return found ? found[0] : null;
}

// ---------------------------------------------------------------------------
// Text clean-up
// ---------------------------------------------------------------------------

const ENTITIES = {
  cent: '¢', sum: '∑', ordm: 'º', nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", deg: '°', micro: 'µ', times: '×', divide: '÷',
  minus: '−', plusmn: '±', rarr: '→', larr: '←', harr: '↔', rlarr: '⇄', ndash: '–', mdash: '—', lsquo: '‘',
  rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…', middot: '·', frac12: '½', frac14: '¼', frac34: '¾',
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', Delta: 'Δ', theta: 'θ', lambda: 'λ', mu: 'μ', pi: 'π',
  rho: 'ρ', sigma: 'σ', omega: 'ω', Omega: 'Ω', epsilon: 'ε', phi: 'φ', radic: '√', infin: '∞', le: '≤',
  aelig: 'æ', eth: 'ð', ccedil: 'ç', rArr: '⇒', int: '∫', part: '∂', empty: '∅',
  ge: '≥', ne: '≠', asymp: '≈', sup2: '²', sup3: '³', sup1: '¹', equiv: '≡', prop: '∝', there4: '∴',
  // Accented letters, for the language papers.
  AElig: 'Æ', Aacute: 'Á', Acirc: 'Â', Agrave: 'À', Aring: 'Å', Atilde: 'Ã', Auml: 'Ä', Ccedil: 'Ç', ETH: 'Ð',
  Eacute: 'É', Ecirc: 'Ê', Egrave: 'È', Euml: 'Ë', Iacute: 'Í', Icirc: 'Î', Igrave: 'Ì', Iuml: 'Ï', Ntilde: 'Ñ',
  OElig: 'Œ', Oacute: 'Ó', Ocirc: 'Ô', Ograve: 'Ò', Oslash: 'Ø', Otilde: 'Õ', Ouml: 'Ö', Scaron: 'Š', THORN: 'Þ',
  Uacute: 'Ú', Ucirc: 'Û', Ugrave: 'Ù', Uuml: 'Ü', Yacute: 'Ý', Yuml: 'Ÿ', aacute: 'á', acirc: 'â', agrave: 'à',
  aring: 'å', atilde: 'ã', auml: 'ä', eacute: 'é', ecirc: 'ê', egrave: 'è', euml: 'ë', iacute: 'í', icirc: 'î',
  igrave: 'ì', iuml: 'ï', laquo: '«', ntilde: 'ñ', oacute: 'ó', ocirc: 'ô', oelig: 'œ', ograve: 'ò', oslash: 'ø',
  otilde: 'õ', ouml: 'ö', raquo: '»', scaron: 'š', szlig: 'ß', thorn: 'þ', uacute: 'ú', ucirc: 'û', ugrave: 'ù',
  uml: '¨', uuml: 'ü', yacute: 'ý', yuml: 'ÿ',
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
  // "Figure of speech" is not a picture.
  if (PICTURE_WORDS.test(text.replace(/\bfig(ure)?s? of speech/gi, ''))) return true;
  const back = text.match(POINTS_BACK);
  if (!back) return false;
  // "The reaction above" is fine when the reaction is written before it.
  const before = text.slice(0, back.index);
  const hasContent = /[=→⇌↔⇄]|[A-Z][a-z]?[₀-₉\d]|\d.*\d|\\\(|\bI\.|\bi\)|\(i\)/.test(before);
  return !(before.replace(/\s/g, '').length >= 8 && hasContent);
}

// ---------------------------------------------------------------------------

// Accounts typed with dots or spaces between the columns become "item | amount"
// lines, the way tables are shown.
function columnsFromLeaders(html) {
  return html
    .split(/(<table[\s\S]*?<\/table>)/i)
    .map((part) => (/^<table/i.test(part) ? splitStackedRows(part) : leadersToColumns(part)))
    .join('')
    .replace(/<\/?(u|ins)>/gi, '');
}

// A row whose cells each hold a stack of lines is really several rows.
function splitStackedRows(table) {
  return table.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (row, inner) => {
    const cells = [...inner.matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) =>
      cell[1].replace(/<\/p>\s*<p[^>]*>/gi, '<br>').split(/<br\s*\/?>/i).map((line) => line.replace(/<\/?(p|u|ins)[^>]*>/gi, '').replace(/&nbsp;|\s+/g, ' ').trim()),
    );
    if (cells.filter((lines) => lines.length >= 2).length < 2) return row;
    const height = Math.max(...cells.map((lines) => lines.length));
    let rows = '';
    for (let i = 0; i < height; i++) {
      if (cells.some((lines) => lines[i])) rows += `<tr>${cells.map((lines) => `<td>${lines[i] || ''}</td>`).join('')}</tr>`;
    }
    return rows;
  });
}

function leadersToColumns(html) {
  const parts = html.replace(/&nbsp;|\u00a0/g, ' ').split(/(<br\s*\/?>|<\/?(?:p|div)[^>]*>|\r?\n)/i);
  const dotted = (html.match(/\.{4,}\s*[^\s.]|\.{2,}[N₦#]\s?\d/g) || []).length >= 2;
  return parts
    .map((part) => {
      if (/^<|^\r?\n$/.test(part)) return part;
      let line = part;
      // Several items run together on one line.
      if (dotted) line = line.replace(/(\.{4,}\s*[N₦#]?\d[\d, ]*(?:\.\d+)?)[ \t]+(?=[A-Z])/g, '$1<br>');
      if (dotted) line = line.replace(/\.{3,}/g, ' | ').replace(/([a-z)])\.{1,2}(?=[N₦#]?\d|\?)/gi, '$1 | ').replace(/(\d|\?)\.{2,}(?=\s|$)/g, '$1');
      line = line.trim().replace(/[ \t]{3,}/g, ' | ');
      line = line.replace(/(\|\s*){2,}/g, '| ').replace(/^\s*\|\s*|\s*\|\s*$/g, '');
      // "II | a check on cash" is a list, not a column.
      return line.replace(/^(\(?[ivx]{1,4}[.)]?|[A-E][.)]?) \| /i, '$1 ');
    })
    .join('');
}

// "Use the information below" is fine when the figures themselves are written out.
function figuresWritten(text) {
  const amounts = text.match(/[N₦#$]\s?\d|\d[\d, ]*\d{3}|\| ?\d|\d+ ?(?:%|k\b|million)/g) || [];
  return amounts.length >= 2 || /(^|\s)\(?ii[.)\s]/im.test(text) || /^one of the options below/i.test(text);
}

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
// Hand corrections for one subject, keyed by the source site's question id.
function loadSourceFixes(subjectSlug) {
  const file = path.join(__dirname, 'data', 'past', 'source-fixes.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8'))[subjectSlug] || {} : {};
}

// Applies one correction to a collected row. Throws when the text it mends is
// no longer there, so a stale correction is noticed.
function applySourceFix(row, fix) {
  for (const [from, to] of fix.replace || []) {
    const holders = [row, ...row.options].filter((item) => (item === row ? row.question : item.text).includes(from));
    if (!holders.length) throw new Error(`source-fixes.json: "${from}" not found in question ${row.id}`);
    for (const item of holders) {
      const key = item === row ? 'question' : 'text';
      // Skip text that already reads as corrected ("by pressing" contains "y pressing").
      const mend = (text) => text.split(from).join(to);
      item[key] = to.includes(from) ? item[key].split(to).map(mend).join(to) : mend(item[key]);
    }
  }
  if (fix.text) row.question = fix.text;
  if (fix.answerText) row.options.find((option) => option.id === row.answerId).text = fix.answerText;
  if (fix.keepFirstSentence) row.question = plain(row.question).replace(/^(.*?[?.]).*$/s, '$1');
}

function collectedSources(file, subject, drop, fixes = {}) {
  if (!subject.classify) throw new Error(`${subject.name} has no classify() for collected questions`);
  const thisYear = new Date().getFullYear();
  const sources = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const row = JSON.parse(line);
    const fix = fixes[row.id];
    if (fix?.drop) { drop(fix.drop); continue; }
    if (fix) applySourceFix(row, fix);
    if (fix?.passage) {
      row.image = '';
      row.passage = { title: '', description: fixes.passages[fix.passage].split('\n').map((line) => `<p>${line}</p>`).join('') };
    }
    if (subject.mend) {
      row.question = subject.mend(row.question || '', row);
      for (const option of row.options) option.text = subject.mend(option.text || '', row);
      if (row.passage?.description) row.passage.description = subject.mend(row.passage.description, row);
    }
    if (subject.cleanOption) for (const option of row.options) option.text = subject.cleanOption(plain(option.text || ''), row.year);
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
    if (subject.missingExtract) {
      if (!passageText && subject.missingExtract(wording)) { drop('refers to an extract the source does not show'); continue; }
    } else if (setBook && /\b(passage|paragraph|extract)\b/i.test(wording)) { drop('passage missing on the source site'); continue; }
    // Diagram file names and site-relative addresses become full addresses.
    bodyHtml = bodyHtml.replace(/(<img[^>]*src=")\/(?!\/)/gi, `$1${COLLECTED_SITE}/`);
    if (row.image) bodyHtml += `<img src="${/^https?:/.test(row.image) ? row.image : `${COLLECTED_SITE}/storage/classroom/${row.image}`}">`;
    if (passageText) bodyHtml = `${row.passage.description}<p></p>${bodyHtml}`;
    const bookLabel = setBook && subject.setBookLabel ? subject.setBookLabel(row.passage.title || '', wording) : '';
    if (bookLabel) bodyHtml = `<p>${bookLabel}</p>${bodyHtml}`;
    if (subject.accounts) bodyHtml = columnsFromLeaders(bodyHtml);
    const optionWording = row.options.map((option) => plain(option.text || '')).join(' / ');
    const topic = subject.topics[setBook && subject.topics.text ? 'text' : subject.classify(wording, Boolean(passageText), optionWording, setBook ? row.passage.title : '', Boolean(row.image))];
    if (!topic) throw new Error(`classify() returned an unknown topic for question ${row.id}`);
    sources.push({
      topic,
      noPictures: Boolean(subject.missingExtract),
      tidyLines: Boolean(subject.tidyLines),
      accounts: Boolean(subject.accounts),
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
  const sources = fs.existsSync(collectedFile) ? collectedSources(collectedFile, subject, drop, loadSourceFixes(subjectSlug)) : sheetSources(packDir, subject);

  {
    for (const { topic, raw, noPictures, accounts, tidyLines } of sources) {
      if (raw.options.length < 4) { drop('no options (theory question)'); continue; }
      if (raw.options.filter((option) => option.correct).length !== 1) { drop('no single marked answer'); continue; }

      const body = clean(raw.bodyHtml);
      const options = raw.options.map((option) => clean(option.html));
      if (options.some((option) => option.images.length > 0) || body.images.length > 1) { drop('diagram inside an option / several diagrams'); continue; }
      if (tidyLines) {
        for (const part of [body, ...options]) part.text = part.text.replace(/[ \t]*\r?\n\s*/g, '\n').trim();
      }
      const optionTexts = options.map((option) => option.text);
      if (body.text.length < 5) { drop('no question text'); continue; }
      if (optionTexts.some((text) => !text)) { drop('blank option'); continue; }
      if (accounts && (body.text.match(/ \| /g) || []).length >= 2) body.text = body.text.replace(/^([A-Za-z][^|\d₦#]*?)[ ]+([N₦#] ?\d[\d, ]*)$/gm, '$1 | $2');
      if (new Set(optionTexts).size !== optionTexts.length) { drop('repeated options'); continue; }
      if (!noPictures && !(accounts && figuresWritten(body.text)) && missingPicture(body.text, body.images.length > 0, /<table/i.test(raw.bodyHtml))) { drop('refers to a diagram the pack does not have'); continue; }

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
