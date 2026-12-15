import { describe, expect, it } from "vitest";
import { barAsI, commonerWord, correctWord, parenAsW, digitsAsLetters, ellAsI, illAsIll, jAsU, phrasePForD, slantAsSlash, soAsFifty, makeIsWord, makeSplitWord, rareDReadAsP, restoreApostrophe, romanThree, paredTo, showsAReadAsR, showsDReadAsP, swapCE, swapRA, swapHN, swapOA, swapRNM } from "../src/lib/dictionary";

const isWord = makeIsWord(new Set("because up versus uh stylized marcus the heroes giants well lip kingdom wronged".split(" ")));

describe("dictionary", () => {
  it("accepts contractions, possessives and ellipsis-joined words", () => {
    expect(isWord("DON'T")).toBe(true);
    expect(isWord("MARCUS'S")).toBe(true);
    expect(isWord("UH...STYLIZED")).toBe(true);
    expect(isWord("BECALISE")).toBe(false);
  });

  it("reads R as A in lettering whose A reads as R (Stylized's balloons)", () => {
    const words = makeIsWord(new Set("speak search make save wait as has jealousy dare detonate battle forward rat hrs".split(" ")));
    expect(showsAReadAsR("SPERK", words)).toBe(true);
    expect(showsAReadAsR("JERLOUSY", words)).toBe(true);
    expect(showsAReadAsR("RS", words)).toBe(false); // too short to show the lettering
    expect(showsAReadAsR("SPEAK", words)).toBe(false);
    expect(swapRA("SPERK", words)).toBe("SPEAK");
    expect(swapRA("SERRCH", words)).toBe("SEARCH");
    expect(swapRA("MRKE", words)).toBe("MAKE");
    expect(swapRA("JERLOUSY", words)).toBe("JEALOUSY");
    expect(swapRA("RS", words)).toBe("AS");
    expect(swapRA("WRIT,", words)).toBe("WAIT,");
    expect(swapRA("PRRE.", words)).toBe("DARE."); // with the lettering's D read as P
    expect(swapRA("VETONRTE", words)).toBe("DETONATE");
    expect(swapRA("ENPEP.", makeIsWord(new Set(["ended"])))).toBe("ENDED.");
    expect(swapRA("KIVS", makeIsWord(new Set(["kids"])))).toBe("KIDS");
    expect(swapRA("RE-ROUTEV", makeIsWord(new Set(["re", "routed"])))).toBe("RE-ROUTED");
    expect(swapRA("NUMAN", makeIsWord(new Set(["human"])))).toBe("HUMAN");
    // A last Y is the lettering's D too, and a rare word it comes to is mended on.
    const p5 = makeIsWord(new Set("should instead faves fades herd head".split(" ")));
    expect(swapRA("SHOULY", p5)).toBe("SHOULD");
    expect(swapRA("INSTERY", p5)).toBe("INSTEAD");
    expect(swapRA("FRVES--", p5)).toBe("FADES--");
    expect(swapRA("HERY", p5)).toBe("HEAD");
    expect(swapRA("HERD", p5)).toBeNull(); // a word stays: the page's mending turns it
    expect(paredTo("PARED", "TO")).toBe("DARED");
    expect(paredTo("PARED", "THE")).toBeNull();
    expect(swapRA("RAT", words)).toBeNull(); // a word stays
    expect(swapRA("ZYLAR", words)).toBeNull(); // no A makes a word of it
    expect(swapRA("sperk", words)).toBeNull(); // capitals only
  });

  it("swaps a c read as e (or e as c) only when exactly one swap makes a word", () => {
    const words = makeIsWord(new Set("mercy face fact fade cede can crush convinced scratch couldn't welcome eat car ear".split(" ")));
    expect(swapCE("merey", words)).toBe("mercy");
    expect(swapCE("(merey,", words)).toBe("(mercy,");
    expect(swapCE("faet.", words)).toBe("fact.");
    expect(swapCE("mercy", words)).toBeNull(); // a word stays
    expect(swapCE("Kylo", words)).toBeNull(); // a name with no swap to a word stays
    expect(swapCE("feee", words)).toBeNull(); // no swap makes a word
    expect(swapCE("MEREY", words)).toBeNull(); // capitals don't close up like that
    expect(swapCE("eede", words)).toBe("cede");
    // The same misread found all through two saved novels, in forms the first rule missed:
    expect(swapCE("ean", words)).toBe("can"); // three letters
    expect(swapCE("ean’t", words)).toBe("can’t"); // a contraction
    expect(swapCE("erush’s", words)).toBe("crush’s"); // a possessive
    expect(swapCE("eouldn’t", words)).toBe("couldn’t");
    expect(swapCE("Weleome", words)).toBe("Welcome");
    expect(swapCE("eonvineed.", words)).toBe("convinced."); // both c's read as e
    expect(swapCE("serateh", words)).toBe("scratch");
    expect(swapCE("eould’ve", makeIsWord(new Set(["could"])))).toBe("could’ve"); // a contraction not on the list
    expect(swapCE("eat", words)).toBeNull(); // "eat" is a word, not "cat" misread
    expect(swapCE("eae", words)).toBeNull(); // "ear"? no: only c/e swaps count, and none makes one word
    expect(swapCE("ee", words)).toBeNull(); // too short
  });

  it("swaps an h read as n (or n as h) only when exactly one swap makes a word", () => {
    const words = makeIsWord(new Set("photographic night here noble home what nothing honey money then than hen".split(" ")));
    expect(swapHN("pnotographic", words)).toBe("photographic");
    expect(swapHN("hight.", words)).toBe("night.");
    expect(swapHN("nere", words)).toBe("here");
    expect(swapHN("hothing....", words)).toBe("nothing....");
    expect(swapHN("wnat", words)).toBe("what");
    expect(swapHN("photographic", words)).toBeNull(); // a word stays
    expect(swapHN("Bramon", words)).toBeNull(); // a name no swap makes a word of stays
    expect(swapHN("hency", words)).toBeNull(); // no single swap makes a word
    expect(swapHN("tnen", words)).toBe("then");
    expect(swapHN("hane", makeIsWord(new Set(["nane", "hahe"])))).toBeNull(); // two swaps make two words: can't tell which
    expect(swapHN("hon", words)).toBeNull(); // too short
    expect(swapHN("NERE", words)).toBeNull(); // capitals don't lose an ascender like that
  });

  it("swaps a c read as e inside the dictionary word a longer word ends in", () => {
    const words = makeIsWord(new Set("dynamic catching fire crone chap case noggin sophist".split(" ")));
    expect(swapCE("Hydrodynamies", words)).toBe("Hydrodynamics"); // hydro + dynamic + s
    expect(swapCE("Hydrodynamie,", words)).toBe("Hydrodynamic,");
    expect(swapCE("aerodynamie", words)).toBe("aerodynamic");
    expect(swapCE("flycatehing!", words)).toBe("flycatching!"); // fly + catching
    expect(swapCE("chaperone", words)).toBeNull(); // "chap" + "crone" would swap the word's first letter: no
    expect(swapCE("Nogginease", words)).toBeNull(); // likewise "noggin" + "case"
    expect(swapCE("Maya", words)).toBeNull(); // a name: no 5-letter word to end in
    expect(swapCE("dynamies", words)).toBeNull(); // no front part: the whole word must be one then
  });

  it("swaps an o read for round-hand a when exactly one swap makes a word", () => {
    const words = makeIsWord(new Set("gave day son oaf pant capital pass".split(" ")));
    expect(swapOA("gove", words)).toBe("gave");
    expect(swapOA("gove,", words)).toBe("gave,");
    expect(swapOA("poss", words)).toBe("pass");
    expect(swapOA("San", words)).toBeNull(); // capitalised: San Diego stays
    expect(swapOA("Capitol", words)).toBeNull();
    expect(swapOA("doy", words)).toBeNull(); // too short to tell
    expect(swapOA("gave", words)).toBeNull(); // a word stays
    expect(swapOA("goov", words)).toBeNull(); // no single swap makes a word
  });

  it("swaps rn read as m (and with c-as-e) when one swap makes a word", () => {
    const words = makeIsWord(new Set("concerns concern learn burning modern morning".split(" ")));
    expect(swapRNM("eoncems", words)).toBe("concerns");
    expect(swapRNM("concems.", words)).toBe("concerns.");
    expect(swapRNM("leam", words)).toBe("learn");
    expect(swapRNM("concerns", words)).toBeNull(); // already a word
    expect(swapRNM("Emery", words)).toBeNull(); // name stays
    expect(swapRNM("Mem", words)).toBeNull(); // too short
    expect(swapRNM("CONCEMS", words)).toBeNull(); // capitals
  });

  it("reads Roman numeral III misread as Ill after a capitalised name", () => {
    expect(romanThree("Ill", "Alexandre")).toBe("III");
    expect(romanThree("Ill,", "Henry")).toBe("III,");
    expect(romanThree("Ill", "Yes.")).toBeNull(); // sentence start: not Roman numeral
    expect(romanThree("Ill", "feel")).toBeNull(); // after lowercase word
    expect(romanThree("ill", "Alexandre")).toBeNull();
    expect(romanThree("Ill", "")).toBeNull();
  });

  it("reads a drawn-out So read as digits before an ellipsis as letters", () => {
    expect(digitsAsLetters("500000...Where")).toBe("Sooooo...Where");
    expect(digitsAsLetters("50...what")).toBe("So...what");
    expect(digitsAsLetters("“500...no")).toBe("“Soo...no");
    expect(digitsAsLetters("500")).toBeNull(); // a number on its own
    expect(digitsAsLetters("1...2...3")).toBeNull();
    expect(digitsAsLetters("500...3")).toBeNull(); // counting
    expect(digitsAsLetters("Noooo...500")).toBeNull();
    expect(digitsAsLetters("5:00...then")).toBeNull();
  });

  it("reads a small l as the capital I it is, where no word has an l", () => {
    const words = makeIsWord(new Set("it is isn't its if in was um whoa sorry look little llama lb ls".split(" ")));
    // A piece of the word that is a lone l: hanging off an ellipsis or a dash.
    expect(ellAsI("l...l", words, 43)).toBe("I...I");
    expect(ellAsI("Um...l", words, 35)).toBe("Um...I");
    expect(ellAsI("Whoa...l...", words, 53)).toBe("Whoa...I...");
    expect(ellAsI("sorry...l", words, 29)).toBe("sorry...I");
    expect(ellAsI("l-l-l", words, 60)).toBe("I-I-I");
    expect(ellAsI("Itis...l", words, 47)).toBe("Itis...I"); // whatever the rest of the word is
    // I's contractions.
    expect(ellAsI("l’m", words, 60)).toBe("I’m");
    expect(ellAsI("“l'll", words, 60)).toBe("“I'll");
    // On its own it can be a bubble's tail, like the bar: only when read surely.
    expect(ellAsI("l", words, 90)).toBe("I");
    expect(ellAsI("l,", words, 60)).toBeNull();
    // A non-word that a capital I makes a word.
    expect(ellAsI("lt", words, 80)).toBe("It");
    expect(ellAsI("lsn’t", words, 80)).toBe("Isn’t");
    expect(ellAsI("lf...", words, 80)).toBe("If...");
    // No word or name starts l + consonant, so a longer one is a name with I.
    expect(ellAsI("lzzy!", words, 87)).toBe("Izzy!");
    expect(ellAsI("lzzy’s....", words, 52)).toBe("Izzy’s....");
    expect(ellAsI("lh", words, 70)).toBeNull(); // too short to be sure of
    // Real words and everything else with an l stay.
    expect(ellAsI("look", words, 90)).toBeNull();
    expect(ellAsI("little...look", words, 90)).toBeNull();
    expect(ellAsI("llama", words, 90)).toBeNull();
    expect(ellAsI("llamas", words, 90)).toBeNull(); // not in this list, still ll
    expect(ellAsI("ls", words, 90)).toBeNull();
    expect(ellAsI("loook", words, 90)).toBeNull(); // l + vowel: could be anything
    expect(ellAsI("Hello", words, 90)).toBeNull();
    expect(ellAsI("LZZY", words, 90)).toBeNull(); // capitals: an L is an L
  });

  it("repairs comic-font misreads only when they turn into real words", () => {
    expect(correctWord("BECALISE...", isWord)).toBe("BECAUSE...");
    expect(correctWord("MARCLIS", isWord)).toBe("MARCUS");
    expect(correctWord("HEROES-VERSLS-GIANTS", isWord)).toBe("HEROES-VERSUS-GIANTS");
    expect(correctWord("PONT", isWord)).toBe("DON'T");
    expect(correctWord("VIDNT", isWord)).toBe("DIDN'T"); // page 124
    expect(correctWord("KINGPOM?", isWord)).toBe("KINGDOM?");
    expect(correctWord("WRONGEPD.", isWord)).toBe("WRONGED.");
    expect(correctWord("ACTNITIES", makeIsWord(new Set(["activities"])))).toBe("ACTIVITIES");
    expect(correctWord("ARRNED...", makeIsWord(new Set(["arrived"])))).toBe("ARRIVED...");
    // A bare-bar I lost between two capitals, in a long word.
    expect(correctWord("POSSBILITY", makeIsWord(new Set(["possibility"])))).toBe("POSSIBILITY");
    expect(barAsI("SECT/IONS", makeIsWord(new Set(["sections"])), 90)).toBe("SECTIONS");
    const split = makeSplitWord(new Set(["a", "i", "am"]), makeIsWord(new Set(["liar", "aware"])));
    expect(split("ALIAR")).toEqual(["A", "LIAR"]);
    expect(split("AWARE")).toBeNull(); // a word already
    expect(correctWord("NEUER", makeIsWord(new Set(["never"])))).toBe("NEVER"); // V read as U
    expect(correctWord("MARCLIS", makeIsWord(new Set(["marcus", "marcvs"])))).toBe("MARCUS"); // the older repairs come first
    expect(correctWord("TNY", makeIsWord(new Set(["tiny"])))).toBe("TNY"); // too short to guess
    expect(correctWord("possbility", makeIsWord(new Set(["possibility"])))).toBe("possbility"); // capitals only
    expect(correctWord("WELL,", isWord)).toBe("WELL,");
    expect(correctWord("LIP", isWord)).toBe("LIP"); // a real word stays, even if it might be UP
    expect(correctWord("XYZZY", isWord)).toBe("XYZZY");
  });

  it("puts back an apostrophe the OCR missed in a contraction", () => {
    expect(restoreApostrophe('"HELL')).toBe(`"HE'LL`);
    expect(restoreApostrophe("YOURE,")).toBe("YOU'RE,");
    expect(restoreApostrophe("THATS")).toBe("THAT'S");
    expect(restoreApostrophe("FLOOR")).toBeNull();
    expect(restoreApostrophe("ILL")).toBeNull(); // too short to trust
    expect(restoreApostrophe("Hell")).toBeNull(); // comic lettering is capitals
  });

  it("spots lettering whose D reads as P, and fixes rare words it turns D words into", () => {
    expect(showsDReadAsP("KINGPOM?", isWord)).toBe(true);
    expect(showsDReadAsP("WRONGEPD.", isWord)).toBe(true);
    expect(showsDReadAsP("KINGDOM", isWord)).toBe(false); // already a word
    expect(showsDReadAsP("XYZP", isWord)).toBe(false);
    expect(rareDReadAsP("PARE")).toBe("DARE");
    expect(rareDReadAsP("PONE,")).toBe("DONE,");
    expect(rareDReadAsP("PIE")).toBeNull(); // pie is common enough to mean pie
    expect(rareDReadAsP("PEAR")).toBeNull();
    expect(rareDReadAsP("PIE.", "TO")).toBe("DIE.");
  });

  it("splits run-together common words, but not names, slang or noise", () => {
    const split = makeSplitWord(new Set("it is you will but the pay to bill magic par part us".split(" ")));
    expect(split("ITIS")).toEqual(["IT", "IS"]);
    expect(split("YOUWILL")).toEqual(["YOU", "WILL"]);
    expect(split("BUTIDIDN'T")).toEqual(["BUT", "I", "DIDN'T"]);
    expect(split("TOPAYTHEBILL")).toEqual(["TO", "PAY", "THE", "BILL"]);
    expect(split("AMAGIC")).toEqual(["A", "MAGIC"]);
    expect(split("IAM")).toEqual(["I", "AM"]);
    expect(split("IIS")).toBeNull(); // tiny, with a lone letter
    expect(makeSplitWord(new Set(["a", "lie", "the"]))("ALIE")).toEqual(["A", "LIE"]);
    expect(makeSplitWord(new Set(["a", "lie", "li", "e"]))("LIEA")).toBeNull(); // a lone letter last
    expect(split("AAAA")).toBeNull();
    expect(split("PARTA")).toBeNull(); // ends in a lone letter
    expect(split("XYZ")).toBeNull();
  });

  it("splits run-together function word + uncommon dictionary word without splitting real compounds or names", () => {
    const split = makeSplitWord(
      new Set("the it to of in on my".split(" ")),
      makeIsWord(new Set("professor smash starlight harris griff".split(" "))),
    );
    expect(split("THEPROFESSOR")).toEqual(["THE", "PROFESSOR"]);
    expect(split("SMASHIT")).toEqual(["SMASH", "IT"]);
    expect(split("STARLIGHT")).toBeNull(); // real dictionary word stays whole
    expect(split("HARRISON")).toBeNull(); // surname ending in -ON must not split
    expect(split("GRIFFIN")).toBeNull(); // name ending in -IN must not split
  });

  it("repairs J-for-U in all-caps non-words and P-for-D in set phrases", () => {
    const words = makeIsWord(new Set(["but", "hrumph", "just"]));
    expect(jAsU("BJT", words)).toBe("BUT");
    expect(jAsU("HRJMPH.", words)).toBe("HRUMPH.");
    expect(jAsU("JUST", words)).toBeNull();
    expect(phrasePForD("PUCK!", "LUCKY")).toBe("DUCK!");
    expect(phrasePForD("PUCK", "HOCKEY")).toBeNull();
  });
});

describe("barAsI", () => {
  const words = makeIsWord(new Set(["it", "is"]));
  it("reads a plain capital I lettered as a bar", () => {
    expect(barAsI("|", words, 95)).toBe("I");
    expect(barAsI("|'M", words, 92)).toBe("I'M");
    expect(barAsI("|T!", words, 60)).toBe("IT!");
  });
  it("leaves bars that are bubble tails, digits and non-words alone", () => {
    expect(barAsI("|", words, 65)).toBeNull();
    expect(barAsI("|74", words, 95)).toBeNull();
    expect(barAsI("|XQ", words, 95)).toBeNull();
    expect(barAsI("IT", words, 95)).toBeNull();
  });
  it("reads a bar that leans into a slash inside a word, when that makes a real word", () => {
    const more = makeIsWord(new Set(["irresponsible", "and", "or", "should", "idea"]));
    expect(barAsI("IRRESPONS/BLE...", more, 81)).toBe("IRRESPONSIBLE...");
    expect(barAsI("AR/STOCRATS", more, 80)).toBe("ARISTOCRATS"); // proper noun not in word list
    expect(barAsI("W/DGET?", more, 80)).toBe("WIDGET?");
    expect(barAsI("/PEA", more, 80)).toBe("IDEA"); // leading slash + P for D
    expect(barAsI("|...should", more, 60)).toBe("I...should");
    expect(barAsI("AND/OR", more, 95)).toBeNull();
    expect(barAsI("W/O", more, 95)).toBeNull();
    expect(barAsI("A/C", more, 95)).toBeNull();
  });

  it("parenAsW: a W read as a bracket and a letter", () => {
    const words = makeIsWord(new Set("worried wait just".split(" ")));
    // Four reads of "WORRIED".
    for (const read of ["(JORRIED", "(DORRIED", "(VORRIED", "(ORRIED"]) expect(parenAsW(read, words)).toBe("WORRIED");
    expect(parenAsW("\u201c(DORRIED,", words)).toBe("\u201cWORRIED,");
    expect(parenAsW("(JUST", words)).toBeNull(); // a real bracket
    expect(parenAsW("(XYZZY", words)).toBeNull(); // no word either way
    expect(parenAsW("WORRIED", words)).toBeNull();
  });
});

describe("misreads next to a reported word", () => {
  it("slanted I and ! read as a slash", () => {
    expect(slantAsSlash("FINN/", "ON", undefined)).toBe("FINN!");
    expect(slantAsSlash("/", undefined, "do")).toBe("I");
    expect(slantAsSlash("/", "not.", "do")).toBe("I");
    expect(slantAsSlash("/", "and", "do")).toBeNull(); // mid-sentence: a stroke, not a word
    expect(slantAsSlash("/", "not.", undefined)).toBeNull();
    expect(slantAsSlash("and/or", "this", "that")).toBeNull();
    expect(slantAsSlash("w/", "coffee", "milk")).toBeNull();
  });

  it(`"I'll" read "Ill" at the start of a sentence`, () => {
    expect(illAsIll("Ill", "Yes.", "cooperate.")).toBe("I'll");
    expect(illAsIll("Ill", undefined, "go")).toBe("I'll");
    expect(illAsIll("Ill", "Alexandre", "is")).toBeNull(); // the numeral III after a name: romanThree
    expect(illAsIll("ill", "feel", "today")).toBeNull();
    expect(illAsIll("Ill", "Yes.", "Finn")).toBeNull();
  });

  it(`"so" read "50" by some reads and "$0" by another`, () => {
    expect(soAsFifty("50", ["50", "$0", "50"])).toBe("so");
    expect(soAsFifty("$0", ["50", "50"])).toBe("so");
    expect(soAsFifty("50.", ["sO"])).toBe("so.");
    // A number every read agrees on stays a number.
    expect(soAsFifty("50", ["50", "50", "50"])).toBeNull();
    expect(soAsFifty("50", [])).toBeNull();
    expect(soAsFifty("so", ["50"])).toBeNull();
    expect(soAsFifty("500", ["$00"])).toBeNull();
  });
});

describe("reads that disagree between two real words a letter apart", () => {
  const isWord = makeIsWord(new Set("told fold need heed needs heeds new hew now how not hot scar sear question quest on".split(" ")));
  const common = new Set("told need needs new now how not hot on".split(" "));

  it("takes the common word over the rare one, however many reads have each", () => {
    expect(commonerWord("fold", ["fold", "told", "fold", "fold", "fold", "fold"], common, isWord)).toBe("told");
    expect(commonerWord("heed", ["need", "heed", "heed"], common, isWord)).toBe("need");
    expect(commonerWord("heeds", ["needs"], common, isWord)).toBe("needs");
    expect(commonerWord("Hew", ["New", "Hew"], common, isWord)).toBe("New"); // in the word's own capitals
    expect(commonerWord("FOLD", ["TOLD"], common, isWord)).toBe("TOLD");
  });

  it("leaves two common words, two rare ones and a common word alone", () => {
    expect(commonerWord("hot", ["not", "not", "not"], common, isWord)).toBeNull(); // no telling
    expect(commonerWord("how", ["now", "now", "now", "now"], common, isWord)).toBeNull();
    expect(commonerWord("sear", ["scar"], common, isWord)).toBeNull();
    expect(commonerWord("told", ["fold", "fold", "fold"], common, isWord)).toBeNull();
    expect(commonerWord("heed", ["heed", "heed"], common, isWord)).toBeNull(); // nobody read anything else
  });

  it("takes a two-letter word only when two reads have it: NE for WE", () => {
    const withWe = new Set([...common, "we"]);
    expect(commonerWord("NE", ["WE", "WE", "NE"], withWe, isWord)).toBe("WE");
    expect(commonerWord("NE", ["WE", "NE"], withWe, isWord)).toBeNull();
    expect(commonerWord("A", ["I", "I"], withWe, isWord)).toBeNull();
    // "ls that helping the pain?": both reads' capital I.
    const withIs = new Set([...common, "is"]);
    expect(commonerWord("ls", ["Is", "Is"], withIs, isWord)).toBe("Is");
    expect(commonerWord("ho,", ["no,", "no,"], new Set([...common, "no"]), isWord)).toBeNull(); // not plain letters
    expect(commonerWord("ho", ["no", "No"], new Set([...common, "no"]), isWord)).toBe("no");
  });

  it("only counts whole words", () => {
    expect(commonerWord("QUESTION", ["QUEST/ON", "QUEST/ON"], common, isWord)).toBeNull();
    expect(commonerWord("heed", ["need.", "nee"], common, isWord)).toBeNull();
  });
});

