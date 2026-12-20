(() => {
  const installed = Symbol.for("lia-calculator.installed");
  if (document[installed]) return;

  const katexKey = Symbol.for("lia-calculator.katex");
  const katexOptions = { output: "htmlAndMathml", trust: false };
  const edgeGap = 8;
  const windows = new Map();
  let pendingTransfer;

  // Dialogs are attached to the body, while LiaScript replaces the launchers on navigation.
  const observer = new MutationObserver(() => {
    for (const [launcher, calculator] of windows) {
      if (launcher.isConnected) continue;

      calculator.minimize();
      calculator.panel.remove();
      windows.delete(launcher);
    }
    if (!windows.size) observer.disconnect();
  });

  // Include the editor here so earlier course headers can open the same window.
  const precedence = { "+": 1, "-": 1, "*": 2, "/": 2 };
  const vectorPrecedence = { ...precedence, dot: 2, cross: 2 };
  // Signed 32-bit words. AND binds more tightly than OR, XOR and XNOR.
  const wordBits = 32;
  const wordLimit = 1n << BigInt(wordBits - 1);
  const bitPrecedence = { AND: 2, OR: 1, XOR: 1, XNOR: 1 };
  const wordPrecedence = { ...bitPrecedence, "+": 3, "-": 3, "*": 4, "/": 4 };
  const radixNames = { 2: "Binär", 8: "Oktal", 10: "Dezimal", 16: "Hexadezimal" };
  const isBaseDigitKey = key => /^[0-9A-F]$/.test(key);
  const isBaseDigit = item => item?.kind === "baseDigit";
  const isWord = value => typeof value?.word === "bigint";
  const texSymbols = {
    "+": "+", "-": "-", "*": "\\cdot ", "/": "\\mathbin{:}", ".": "{,}", dot: "\\circ ", cross: "\\times ",
    ...Object.fromEntries(Object.keys(bitPrecedence).map(op => [op, "\\mathbin{\\mathrm{" + op + "}}"])),
  };
  const displayDigits = 15;
  const maxPowerDigits = 10000n;

  const supportsCalculationMode = (mode, required) => mode === required ||
    (mode === "algebra" && (required === "vector" || required === "matrix"));
  const vectorExpressionMode = mode => mode === "real" || supportsCalculationMode(mode, "vector");
  const acceptsVectors = (profile, mode) => profile === "wissenschaftlich" && vectorExpressionMode(mode);
  const isGroup = node => node?.kind === "group" || node?.kind === "vectorLiteral";
  const isOperator = item => typeof item === "string" &&
    (Object.hasOwn(vectorPrecedence, item) || Object.hasOwn(bitPrecedence, item));
  const isDigit = item => typeof item === "string" && /^[0-9]$/.test(item);
  const isNumberPart = item => item === "." || isDigit(item);
  const isNode = item => item !== null && typeof item === "object";
  const isExact = value => "numerator" in value;
  const absolute = value => value < 0n ? -value : value;
  const newRow = owner => ({ items: [], owner });
  const position = (row, offset = 0) => ({ row, offset });

  class FormulaError extends Error {
    constructor(message, at) {
      super(message);
      this.at = at;
    }
  }

  function fraction(numerator, denominator = 1n) {
    if (numerator === 0n) return { numerator: 0n, denominator: 1n };

    let a = absolute(numerator);
    let b = absolute(denominator);
    while (b !== 0n) [a, b] = [b, a % b];
    const factor = denominator < 0n ? -a : a;
    return { numerator: numerator / factor, denominator: denominator / factor };
  }

  function decimalFraction(text) {
    const [mantissa, exponent = "0"] = text.split("e");
    const [whole, decimals = ""] = mantissa.split(".");
    const numerator = BigInt(whole + decimals);
    const scale = decimals.length - Number(exponent);
    return scale < 0
      ? fraction(numerator * 10n ** BigInt(-scale))
      : fraction(numerator, 10n ** BigInt(scale));
  }

  // Round the decimal display to fifteen significant digits using the exact fraction.
  function formatDecimal({ numerator, denominator }) {
    if (numerator === 0n) return "0";

    const sign = numerator < 0n ? "-" : "";
    const magnitude = absolute(numerator);
    let exponent = magnitude.toString().length - denominator.toString().length;
    const estimate = 10n ** BigInt(Math.abs(exponent));
    if (exponent >= 0 ? magnitude < denominator * estimate : magnitude * estimate < denominator) exponent--;

    const scale = displayDigits - 1 - exponent;
    const factor = 10n ** BigInt(Math.abs(scale));
    const scaled = scale < 0 ? magnitude : magnitude * factor;
    const step = scale < 0 ? denominator * factor : denominator;
    const rounded = ((2n * scaled + step) / (2n * step)).toString();
    exponent = rounded.length - 1 - scale;
    const digits = rounded.replace(/0+$/, "");

    if (exponent >= displayDigits || exponent < -6) {
      const mantissa = digits.length === 1 ? digits : digits[0] + "." + digits.slice(1);
      return sign + mantissa + "e" + exponent;
    }
    if (exponent < 0) return sign + "0." + "0".repeat(-exponent - 1) + digits;

    const decimalAt = exponent + 1;
    const whole = digits.slice(0, decimalAt).padEnd(decimalAt, "0");
    const decimals = digits.slice(decimalAt);
    return sign + whole + (decimals ? "." + decimals : "");
  }

  // Constants use NIST's CODATA 2010 archive. Unit factors follow NIST SP 811.
  const constantSource = "https://physics.nist.gov/cuu/Constants/ArchiveASCII/allascii_2010.txt";
  const unitSource = "https://www.nist.gov/pml/special-publication-811/nist-guide-si-appendix-b-conversion-factors/nist-guide-si-appendix-b8";
  const constants = [
    ["h", "h", "Planck-Konstante", "6.62606957e-34", "J\\,s"],
    ["hbar", "\\hbar", "Reduzierte Planck-Konstante", "1.054571726e-34", "J\\,s"],
    ["c0", "c_0", "Lichtgeschwindigkeit im Vakuum", "299792458", "m/s", true],
    ["eps0", "\\varepsilon_0", "Elektrische Feldkonstante", "8.854187817e-12", "F/m"],
    ["mu0", "\\mu_0", "Magnetische Feldkonstante", "1.2566370614e-6", "N/A^2"],
    ["z0", "Z_0", "Wellenausbreitungswiderstand des Vakuums", "376.730313461", "\\Omega"],
    ["G", "G", "Gravitationskonstante", "6.67384e-11", "m^3/(kg\\,s^2)"],
    ["lp", "l_P", "Planck-Länge", "1.616199e-35", "m"],
    ["tp", "t_P", "Planck-Zeit", "5.39106e-44", "s"],
    ["muN", "\\mu_N", "Kernmagneton", "5.05078353e-27", "J/T"],
    ["muB", "\\mu_B", "Bohrsches Magneton", "9.27400968e-24", "J/T"],
    ["charge", "e", "Elementarladung", "1.602176565e-19", "C"],
    ["phi0", "\\Phi_0", "Magnetisches Flussquant", "2.067833758e-15", "Wb"],
    ["g0", "G_0", "Leitwertquant", "7.7480917346e-5", "S"],
    ["kj", "K_J", "Josephson-Konstante", "483597.870e9", "Hz/V"],
    ["rk", "R_K", "Von-Klitzing-Konstante", "25812.8074434", "\\Omega"],
    ["mp", "m_p", "Protonenmasse", "1.672621777e-27", "kg"],
    ["mn", "m_n", "Neutronenmasse", "1.674927351e-27", "kg"],
    ["me", "m_e", "Elektronenmasse", "9.10938291e-31", "kg"],
    ["mmu", "m_\\mu", "Myonenmasse", "1.883531475e-28", "kg"],
    ["a0", "a_0", "Bohrscher Radius", "5.2917721092e-11", "m"],
    ["alpha", "\\alpha", "Feinstrukturkonstante", "7.2973525698e-3", ""],
    ["re", "r_e", "Klassischer Elektronenradius", "2.8179403267e-15", "m"],
    ["lambdaC", "\\lambda_C", "Compton-Wellenlänge des Elektrons", "2.4263102389e-12", "m"],
    ["gammaP", "\\gamma_p", "Gyromagnetisches Verhältnis des Protons", "2.675222005e8", "1/(s\\,T)"],
    ["lambdaP", "\\lambda_{Cp}", "Compton-Wellenlänge des Protons", "1.32140985623e-15", "m"],
    ["lambdaN", "\\lambda_{Cn}", "Compton-Wellenlänge des Neutrons", "1.3195909068e-15", "m"],
    ["rydberg", "R_\\infty", "Rydberg-Konstante", "10973731.568539", "1/m"],
    ["mup", "\\mu_p", "Magnetisches Moment des Protons", "1.410606743e-26", "J/T"],
    ["mue", "\\mu_e", "Magnetisches Moment des Elektrons", "-9.28476430e-24", "J/T"],
    ["mun", "\\mu_n", "Magnetisches Moment des Neutrons", "-9.6623647e-27", "J/T"],
    ["mumu", "\\mu_\\mu", "Magnetisches Moment des Myons", "-4.49044807e-26", "J/T"],
    ["mtau", "m_\\tau", "Tauonenmasse", "3.16747e-27", "kg"],
    ["u", "u", "Atomare Masseneinheit", "1.660538921e-27", "kg"],
    ["F", "F", "Faraday-Konstante", "96485.3365", "C/mol"],
    ["NA", "N_A", "Avogadro-Konstante", "6.02214129e23", "1/mol"],
    ["k", "k", "Boltzmann-Konstante", "1.3806488e-23", "J/K"],
    ["Vm", "V_m", "Molares Gasvolumen bei 273,15 K und 101,325 kPa", "22.413968e-3", "m^3/mol"],
    ["R", "R", "Molare Gaskonstante", "8.3144621", "J/(mol\\,K)"],
    ["c1", "c_1", "Erste Strahlungskonstante", "3.74177153e-16", "W\\,m^2"],
    ["c2", "c_2", "Zweite Strahlungskonstante", "1.4387770e-2", "m\\,K"],
    ["sigma", "\\sigma", "Stefan-Boltzmann-Konstante", "5.670373e-8", "W/(m^2\\,K^4)"],
    ["g", "g_n", "Normfallbeschleunigung", "9.80665", "m/s^2", true],
    ["atm", "p_{\\mathrm{atm}}", "Standardatmosphäre", "101325", "Pa", true],
    ["rk90", "R_{K-90}", "Konventioneller Von-Klitzing-Wert", "25812.807", "\\Omega", true],
    ["kj90", "K_{J-90}", "Konventioneller Josephson-Wert", "483597.9e9", "Hz/V", true],
    ["t", "t_0", "Null Grad Celsius in Kelvin", "273.15", "K", true],
  ];

  // Each pair is stored once. The second direction inverts the same conversion.
  // Exact decimal factors can also be expressed as a ratio of two integers.
  const conversions = [
    ["Länge", [
      ["in", "cm", "2.54"], ["ft", "m", "0.3048"], ["yd", "m", "0.9144"],
      ["mi", "km", "1.609344"], ["nmi", "m", "1852"],
      ["pc", "km", 3.085678e13], ["\\mathring{A}", "m", "1e-10"], ["fm", "m", "1e-15"],
      ["ch", "m", "79200/3937"], ["au", "m", "149597870700"],
      ["ly", "m", "9460730472580800"], ["mil", "m", "0.0000254"], ["fath", "m", "7200/3937"],
    ]],
    ["Fläche", [
      ["acre", "m^2", "62726400000/15499969"], ["b", "m^2", "1e-28"],
      ["a", "m^2", "100"], ["ha", "m^2", "10000"],
      ["ft^2", "m^2", "0.09290304"], ["in^2", "cm^2", "6.4516"], ["mi^2", "km^2", "2.589988110336"],
    ]],
    ["Volumen", [
      ["gal_{US}", "L", "3.785411784"], ["gal_{UK}", "L", "4.54609"], ["L", "m^3", "0.001"],
      ["bu_{US}", "L", "35.23907016688"], ["bbl_{US}", "L", "158.987294928"],
      ["BRT", "m^3", "2.8316846592"], ["floz_{US}", "mL", "29.5735295625"],
      ["floz_{UK}", "mL", "28.4130625"], ["ft^3", "m^3", "0.028316846592"],
      ["in^3", "m^3", "0.000016387064"],
    ]],
    ["Winkel", [["U", "rad", 2 * Math.PI]]],
    ["Masse", [
      ["oz", "g", "28.349523125"], ["lb", "kg", "0.45359237"], ["t", "kg", "1000"],
      ["ton_{long}", "kg", "1016.0469088"], ["ton_{short}", "kg", "907.18474"], ["ct", "g", "0.2"],
    ]],
    ["Zeit", [["a_{trop}", "s", 31556930], ["min", "s", "60"], ["h", "s", "3600"], ["d", "s", "86400"]]],
    ["Geschwindigkeit", [["km/h", "m/s", "5/18"], ["mi/h", "m/s", "0.44704"], ["kn", "m/s", "463/900"]]],
    ["Beschleunigung", [["Gal", "m/s^2", "0.01"]]],
    ["Drehmoment", [["N\\,m", "dyn\\,cm", "1e7"]]],
    ["Kraft", [["dyn", "N", "1e-5"], ["lbf", "N", "4.4482216152605"], ["kgf", "N", "9.80665"]]],
    ["Druck", [
      ["atm", "Pa", "101325"], ["mmHg", "Pa", 133.3224], ["kgf/cm^2", "Pa", "98066.5"],
      ["psi", "kPa", "8896443230521/1290320000000"], ["bar", "Pa", "100000"], ["dyn/cm^2", "Pa", "0.1"],
      ["psi", "Pa", "8896443230521/1290320000"], ["mmH_2O", "Pa", "9.80665"], ["inHg", "Pa", 3386.389],
    ]],
    ["Energie", [
      ["kgf\\,m", "J", "9.80665"], ["cal_{15}", "J", 4.1858], ["erg", "J", "1e-7"],
      ["eV", "J", 1.602176565e-19], ["Btu_{IT}", "J", 1055.056], ["cal_{IT}", "J", "4.1868"],
      ["cal_{th}", "J", "4.184"], ["kWh", "J", "3600000"],
    ]],
    ["Leistung", [["hp", "kW", 0.7456999]]],
    ["Wärmestrom", [["Btu_{IT}/min", "W", 17.58426]]],
    ["Temperatur", [["{}^\\circ F", "{}^\\circ C", "5/9", "-160/9"]]],
    ["Spezifische Wärme", [["cal_{th}/(g\\,K)", "J/(kg\\,K)", "4184"]]],
    ["Viskosität", [["P", "Pa\\,s", "0.1"], ["St", "m^2/s", "1e-4"]]],
    ["Magnetismus", [["G", "T", "1e-4"], ["Oe", "A/m", 79.57747], ["Mx", "Wb", "1e-8"], ["\\gamma", "T", "1e-9"]]],
    ["Photometrie", [["sb", "cd/m^2", "1e4"], ["ph", "lx", "1e4"]]],
    ["Radioaktivität", [["Ci", "Bq", "3.7e10"], ["rad", "Gy", "0.01"], ["rem", "Sv", "0.01"], ["R", "C/kg", "2.58e-4"]]],
  ];


  const angleSymbols = { deg: "{}^\\circ", rad: "\\mathrm{rad}", gon: "\\mathrm{gon}" };
  const halfTurn = { deg: 180n, gon: 200n };
  const piValue = coefficient => coefficient.numerator === 0n ? fraction(0n) : { pi: coefficient };
  const unitTex = unit => unit ? "\\,\\mathrm{" + unit + "}" : "";
  const scientificVariables = ["A", "B", "C", "D", "E", "F", "x", "y", "M"];
  function unitName(unit) {
    return unit.replaceAll("{}^\\circ F", "Grad Fahrenheit").replaceAll("{}^\\circ C", "Grad Celsius")
      .replaceAll("\\mathring{A}", "Å").replaceAll("\\gamma", "Gamma")
      .replaceAll("\\,", "·").replaceAll("_", " ").replace(/[{}]/g, "");
  }

  function fractionValue(text) {
    const [numerator, denominator] = text.split("/");
    return denominator === undefined ? decimalFraction(numerator) : fraction(BigInt(numerator), BigInt(denominator));
  }

  function scalarValue(value, at, context) {
    if (value.angle) return angleIn(value.angle, value.unit, context.angleUnit, at);
    return value.primary ?? value;
  }

  function angleIn(value, source, target, at) {
    if (source === target || isExact(value) && isZero(value)) return value;
    if (source !== "rad" && isExact(value)) {
      if (target === "rad") return piValue(fraction(value.numerator, value.denominator * halfTurn[source]));
      return fraction(value.numerator * halfTurn[target], value.denominator * halfTurn[source]);
    }
    if (source === "rad" && value.pi) {
      return fraction(value.pi.numerator * halfTurn[target], value.pi.denominator);
    }
    const scale = { deg: 180, gon: 200, rad: Math.PI };
    return approximate(asNumber(value, at) / scale[source] * scale[target], at);
  }

  function exactAngles(value, implicitUnit) {
    const unit = value.unit ?? implicitUnit;
    const magnitude = value.angle ?? value;
    if (unit === "rad" && magnitude.pi) return magnitude.pi;
    if (isExact(magnitude)) {
      if (isZero(magnitude)) return fraction(0n);
      if (unit !== "rad") return fraction(magnitude.numerator, magnitude.denominator * halfTurn[unit]);
    }
    return null;
  }

  function trig(kind, value, at, context) {
    const exact = exactAngles(value, context.angleUnit);
    if (exact) {
      const shifted = kind === "cos" ? fraction(2n * exact.numerator + exact.denominator, 2n * exact.denominator) : exact;
      const scale = kind === "tan" ? 4n : 6n;
      const turns = shifted.numerator * scale;
      if (turns % shifted.denominator === 0n) {
        const period = kind === "tan" ? 4n : 12n;
        const index = Number((turns / shifted.denominator % period + period) % period);
        if (kind === "tan") {
          if (index === 2) throw new FormulaError("Tangens ist an diesem Winkel undefiniert", at);
          return fraction([0n, 1n, 0n, -1n][index]);
        }
        const doubled = [0n, 1n, null, 2n, null, 1n, 0n, -1n, null, -2n, null, -1n][index];
        if (doubled !== null) return fraction(doubled, 2n);
      }
    }

    const radians = angleIn(value.angle ?? value, value.unit ?? context.angleUnit, "rad", at);
    const number = asNumber(radians, at);
    if (kind === "tan" && Math.abs(Math.cos(number)) < 1e-14) {
      throw new FormulaError("Tangens ist an diesem Winkel undefiniert", at);
    }
    return approximate(Math[kind](number), at);
  }

  function inverseTrig(kind, value, at) {
    const number = asNumber(value, at);
    if ((kind === "asin" || kind === "acos") && Math.abs(number) > 1) {
      throw new FormulaError("Argument muss zwischen −1 und 1 liegen", at);
    }
    if (isExact(value)) {
      const special = {
        asin: new Map([[-1, [-1n, 2n]], [-0.5, [-1n, 6n]], [0, [0n, 1n]], [0.5, [1n, 6n]], [1, [1n, 2n]]]),
        acos: new Map([[-1, [1n, 1n]], [-0.5, [2n, 3n]], [0, [1n, 2n]], [0.5, [1n, 3n]], [1, [0n, 1n]]]),
        atan: new Map([[-1, [-1n, 4n]], [0, [0n, 1n]], [1, [1n, 4n]]]),
      }[kind].get(number);
      if (special) {
        const candidate = decimalFraction(String(number));
        if (candidate.numerator === value.numerator && candidate.denominator === value.denominator) {
          return { angle: piValue(fraction(...special)), unit: "rad" };
        }
      }
    }
    return { angle: approximate(Math[kind](number), at), unit: "rad" };
  }

  function negate(value, at) {
    if (value.matrix) return matrixValue(value.matrix.map(row => row.map(entry => negate(entry, at))));
    if (value.vector) return vectorValue(value.vector.map(component => negate(component, at)));
    if (value.complex) return complexValue(negate(value.complex.real, at), negate(value.complex.imaginary, at));
    if (value.radicals) return radicalValue(value.radicals.map(term => negate(term, at)));
    if (value.angle) return { ...value, angle: negate(value.angle, at) };
    if (value.pi) return piValue(negate(value.pi, at));
    return isExact(value) ? { ...value, numerator: -value.numerator } : approximate(-asNumber(value, at), at);
  }

  function integer(value, at) {
    if (isExact(value) && value.denominator === 1n) return value.numerator;
    throw new FormulaError("Hier ist eine ganze Zahl nötig", at);
  }

  function boundedInteger(value, minimum, maximum, at, label) {
    const number = integer(value, at);
    if (number < minimum || number > maximum) {
      throw new FormulaError(label + " muss zwischen " + minimum + " und " + maximum + " liegen", at);
    }
    return number;
  }

  function gcd(a, b) {
    a = absolute(a);
    b = absolute(b);
    while (b !== 0n) [a, b] = [b, a % b];
    return a;
  }

  function compareFractions(a, b) {
    const difference = a.numerator * b.denominator - b.numerator * a.denominator;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  function logarithm(value, base, at, baseAt) {
    const one = fraction(1n);
    if (isExact(base) && compareFractions(base, one) === 0) {
      throw new FormulaError("Die Logarithmusbasis darf nicht 1 sein", baseAt);
    }
    if (isExact(value) && isExact(base) && value.numerator > 0n && base.numerator > 0n) {
      const valueDirection = compareFractions(value, one);
      const baseDirection = compareFractions(base, one);
      const target = valueDirection < 0 ? fraction(value.denominator, value.numerator) : value;
      const step = baseDirection < 0 ? fraction(base.denominator, base.numerator) : base;
      let current = one;
      for (let exponent = 0; exponent <= 512; exponent++) {
        const order = compareFractions(current, target);
        if (order === 0) return fraction(BigInt(exponent * valueDirection * baseDirection));
        if (order > 0 || current.denominator.toString().length > 4096) break;
        current = fraction(current.numerator * step.numerator, current.denominator * step.denominator);
      }
    }
    const x = asNumber(value, at);
    const b = asNumber(base, baseAt);
    if (x <= 0) throw new FormulaError("Logarithmusargument muss positiv sein", at);
    if (b <= 0 || b === 1) throw new FormulaError("Logarithmusbasis muss positiv und verschieden von 1 sein", baseAt);
    return approximate(Math.log(x) / Math.log(b), at);
  }

  function roundAt(value, places) {
    const factor = 10n ** BigInt(Math.abs(places));
    const numerator = value.numerator * (places < 0 ? 1n : factor);
    const denominator = value.denominator * (places < 0 ? factor : 1n);
    const rounded = (2n * absolute(numerator) + denominator) / (2n * denominator);
    const signed = numerator < 0n ? -rounded : rounded;
    return places < 0 ? fraction(signed * factor) : fraction(signed, factor);
  }

  function decimalOrder(value) {
    if (value.numerator === 0n) return 0;
    const n = absolute(value.numerator);
    const d = value.denominator;
    const order = n.toString().length - d.toString().length;
    const span = 10n ** BigInt(Math.abs(order));
    return (order < 0 ? n * span < d : n < d * span) ? order - 1 : order;
  }

  function displayPlaces(value, context) {
    if (context.notation === "fix") return context.digits;
    if (context.notation === "norm") return displayDigits - 1 - decimalOrder(value);
    return Math.max(1, context.digits) - 1 - decimalOrder(value);
  }

  function fixedText(value, places) {
    const factor = 10n ** BigInt(places);
    const digits = (absolute(value.numerator) * factor / value.denominator).toString().padStart(places + 1, "0");
    const text = places === 0 ? digits : digits.slice(0, -places) + "." + digits.slice(-places);
    return (value.numerator < 0n ? "-" : "") + text;
  }

  function numericFraction(value, at) {
    return isExact(value) ? value : decimalFraction(String(asNumber(value, at)));
  }

  function displayDecimal(value, context) {
    if (context.notation === "norm") return formatDecimal(value);

    const rounded = roundAt(value, displayPlaces(value, context));
    if (context.notation === "fix") return fixedText(rounded, context.digits);

    const order = decimalOrder(rounded);
    const exponent = context.notation === "eng" ? Math.floor(order / 3) * 3 : order;
    const power = 10n ** BigInt(Math.abs(exponent));
    const mantissa = exponent < 0 ? fraction(rounded.numerator * power, rounded.denominator)
      : fraction(rounded.numerator, rounded.denominator * power);
    const places = Math.max(0, Math.max(1, context.digits) - 1 - (order - exponent));
    return fixedText(mantissa, places) + "e" + exponent;
  }

  function numericalDerivative(sample, x, at) {
    const h = Math.cbrt(Number.EPSILON) * Math.max(1, Math.abs(x));
    const center = sample(x);
    const forward = sample(x + h);
    const backward = sample(x - h);
    const coarse = (forward - backward) / (2 * h);
    const fine = (sample(x + h / 2) - sample(x - h / 2)) / h;
    const disagreement = Math.abs((forward - center) / h - (center - backward) / h);
    if (Math.abs(fine - coarse) > 1e-5 * Math.max(1, Math.abs(fine)) ||
        disagreement > 0.001 * Math.max(1, Math.abs(fine))) {
      throw new FormulaError("Ableitung an dieser Stelle nicht zuverlässig bestimmbar", at);
    }
    return approximate((4 * fine - coarse) / 3, at);
  }

  function numericalIntegral(sample, a, b, at) {
    if (a === b) return approximate(0, at);

    const middle = (left, right) => left / 2 + right / 2;
    const simpson = (left, right, f0, f1, f2) => (right - left) * (f0 / 6 + f1 * (2 / 3) + f2 / 6);
    const f0 = sample(a);
    const f1 = sample(middle(a, b));
    const f2 = sample(b);
    const estimate = simpson(a, b, f0, f1, f2);
    function refine(left, right, y0, y1, y2, previous, tolerance, depth) {
      const mid = middle(left, right);
      const leftMid = sample(middle(left, mid));
      const rightMid = sample(middle(mid, right));
      const low = simpson(left, mid, y0, leftMid, y1);
      const high = simpson(mid, right, y1, rightMid, y2);
      const difference = low + high - previous;
      if (Math.abs(difference) <= 15 * tolerance) return low + high + difference / 15;
      if (depth === 0 || !Number.isFinite(difference)) {
        throw new FormulaError("Integration erreicht die Zieltoleranz nicht", at);
      }

      return refine(left, mid, y0, leftMid, y1, low, tolerance / 2, depth - 1) +
        refine(mid, right, y1, rightMid, y2, high, tolerance / 2, depth - 1);
    }
    return approximate(refine(a, b, f0, f1, f2, estimate, 1e-9 * Math.max(1, Math.abs(estimate)), 18), at);
  }

  function numericalSolve(sample, start, at) {
    let x = start;
    let error = sample(x);
    const tolerance = 1e-10 * Math.min(1, Math.abs(error));
    for (let iteration = 0; iteration < 55; iteration++) {
      if (Math.abs(error) <= tolerance) {
        const solution = approximate(x, at);
        return { primary: solution, items: [["x", solution], ["\\text{Residuum}", approximate(error, at)]] };
      }
      const h = Math.cbrt(Number.EPSILON) * Math.max(1, Math.abs(x));
      const slope = (sample(x + h) - sample(x - h)) / (2 * h);
      if (!Number.isFinite(slope) || slope === 0) break;

      let step = error / slope;
      let accepted = false;
      for (let attempt = 0; attempt < 12; attempt++) {
        const candidate = x - step;
        try {
          const next = sample(candidate);
          if (candidate !== x && Math.abs(next) < Math.abs(error)) {
            x = candidate;
            error = next;
            accepted = true;
            break;
          }
        } catch (issue) {
          if (!(issue instanceof FormulaError) || issue.message === computationLimit) throw issue;
        }
        step /= 2;
      }
      if (!accepted) break;
    }
    throw new FormulaError("Keine Konvergenz. Wähle einen anderen Startwert.", at);
  }

  const computationLimit = "Rechengrenze erreicht. Vereinfache den Term oder verkleinere den Bereich.";

  function evaluatorFor(editor) {
    return {
      angleUnit: editor.angleUnit,
      notation: editor.notation,
      digits: editor.digits,
      profile: editor.profile,
      calculationMode: editor.calculationMode,
      values: editor.values,
      ans: editor.ans,
      vectorAns: editor.vectorAns,
      vectorMemory: editor.vectorMemory,
      matrixAns: editor.matrixAns,
      matrixMemory: editor.matrixMemory,
      work: { remaining: 50000, rows: new WeakMap() },
    };
  }

  function usingX(context, x) {
    return { ...context, x };
  }


  function approximate(number, at) {
    if (!Number.isFinite(number)) throw new FormulaError("Ergebnis außerhalb des Rechenbereichs", at);
    return { approximation: number };
  }

  function asNumber(value, at, context) {
    value = requireRealComponent(value, at);
    if (value.radicals) {
      const number = value.radicals.reduce((sum, term, index) =>
        sum + asNumber(term, at) * Math.sqrt(Number(radicalBasis[index])), 0);
      return approximate(number, at).approximation;
    }
    if (value.angle) return asNumber(angleIn(value.angle, value.unit, context?.angleUnit ?? "rad", at), at);
    if (value.primary) return asNumber(value.primary, at, context);
    if (value.pi) return approximate(asNumber(value.pi, at) * Math.PI, at).approximation;
    if (value.euler) return Math.E;
    if (!isExact(value)) return value.approximation;

    const number = Number(formatDecimal(value));
    if (!Number.isFinite(number) || (number === 0 && value.numerator !== 0n)) {
      throw new FormulaError("Wert außerhalb des Rechenbereichs für Näherungen", at);
    }
    return number;
  }

  function isZero(value) {
    if (value.complex) return isZero(value.complex.real) && isZero(value.complex.imaginary);
    return isExact(value) ? value.numerator === 0n : value.approximation === 0;
  }

  function applyOperator(operator, left, right, at, context, leftAt = at) {
    left = scalarValue(left, leftAt, context);
    right = scalarValue(right, at, context);
    const vectorProduct = operator === "dot" || operator === "cross";
    if (!vectorProduct && (left.matrix || right.matrix)) {
      if (context?.profile !== "wissenschaftlich" || !supportsCalculationMode(context.calculationMode, "matrix")) {
        throw new FormulaError("Matrizen sind in diesem Modus nicht freigegeben", at);
      }
      return matrixOperator(operator, left, right, leftAt, at, context);
    }
    if (vectorProduct || left.vector || right.vector) {
      if (!acceptsVectors(context?.profile, context?.calculationMode)) {
        throw new FormulaError("Vektoren sind in diesem Modus nicht freigegeben", at);
      }
      return vectorOperator(operator, left, right, leftAt, at, context);
    }
    if (operator === "/" && isZero(right)) throw new FormulaError("Division durch 0", at);
    if (left.complex || right.complex) {
      if (context?.profile !== "wissenschaftlich" || context.calculationMode !== "complex") {
        throw new FormulaError("Hier ist eine reelle Zahl nötig", at);
      }
      return complexOperator(operator, left, right, at, context);
    }
    if ((left.radicals || right.radicals) && isExactComponent(left) && isExactComponent(right)) {
      return radicalOperator(operator, left, right, at);
    }

    if (left.pi && right.pi) {
      if (operator === "/") return applyOperator("/", left.pi, right.pi, at, context);
      if (operator === "+" || operator === "-") return piValue(applyOperator(operator, left.pi, right.pi, at, context));
    }
    if (left.pi && isExact(right)) {
      if (operator === "*" || operator === "/") return piValue(applyOperator(operator, left.pi, right, at, context));
      if (isZero(right)) return left;
    }
    if (isExact(left) && right.pi) {
      if (operator === "*") return piValue(applyOperator("*", left, right.pi, at, context));
      if (isZero(left) && operator !== "/") return operator === "+" ? right : negate(right, at);
    }

    if (isExact(left) && isExact(right)) {
      const a = left.numerator;
      const b = left.denominator;
      const c = right.numerator;
      const d = right.denominator;
      if (operator === "*") return fraction(a * c, b * d);
      if (operator === "/") return fraction(a * d, b * c);
      return fraction(operator === "+" ? a * d + c * b : a * d - c * b, b * d);
    }

    const a = asNumber(left, at);
    const b = asNumber(right, at);
    if (operator === "*") return approximate(a * b, at);
    if (operator === "/") return approximate(a / b, at);
    return approximate(operator === "+" ? a + b : a - b, at);
  }

  // Exact coefficients in the basis 1, sqrt(2), sqrt(3), sqrt(6).
  const radicalBasis = [1n, 2n, 3n, 6n];

  function radicalValue(coefficients) {
    return coefficients.slice(1).every(isZero) ? coefficients[0] : { radicals: coefficients };
  }

  function radicalTerms(value) {
    return value.radicals ?? [value, fraction(0n), fraction(0n), fraction(0n)];
  }

  function standardRadical(basis, coefficient = fraction(1n)) {
    return radicalValue(radicalBasis.map((_, index) => index === basis ? coefficient : fraction(0n)));
  }

  function multiplyRadicals(left, right, at) {
    const coefficients = radicalBasis.map(() => fraction(0n));
    for (const [i, a] of radicalTerms(left).entries()) {
      if (isZero(a)) continue;
      for (const [j, b] of radicalTerms(right).entries()) {
        if (isZero(b)) continue;
        // The common square roots contribute an integer and the others form the next basis term.
        const term = fraction(a.numerator * b.numerator * radicalBasis[i & j], a.denominator * b.denominator);
        coefficients[i ^ j] = applyOperator("+", coefficients[i ^ j], term, at);
      }
    }
    return radicalValue(coefficients);
  }

  function radicalOperator(operator, left, right, at) {
    if (operator === "*") return multiplyRadicals(left, right, at);
    if (operator === "/") {
      if (isExact(right)) {
        return radicalValue(radicalTerms(left).map(term => applyOperator("/", term, right, at)));
      }
      const [a, b, c, d] = right.radicals;
      // The product with all three conjugates is rational.
      const conjugates = [
        radicalValue([a, negate(b, at), c, negate(d, at)]),
        radicalValue([a, b, negate(c, at), negate(d, at)]),
        radicalValue([a, negate(b, at), negate(c, at), d]),
      ];
      const product = conjugates.reduce((value, conjugate) => multiplyRadicals(value, conjugate, at), fraction(1n));
      const denominator = multiplyRadicals(right, product, at);
      const numerator = multiplyRadicals(left, product, at);
      return radicalValue(radicalTerms(numerator).map(term => applyOperator("/", term, denominator, at)));
    }
    const a = radicalTerms(left);
    return radicalValue(radicalTerms(right).map((term, index) => applyOperator(operator, a[index], term, at)));
  }

  const isExactComponent = value => isExact(value) || Boolean(value.radicals);
  const complexValue = (real, imaginary) => ({ complex: { real, imaginary } });
  const complexParts = value => value.complex ?? { real: value, imaginary: fraction(0n) };

  function realComponent(value, at) {
    if (!value.complex) return value;
    if (isZero(value.complex.imaginary)) return value.complex.real;
    throw new FormulaError("Hier ist eine reelle Zahl nötig", at);
  }

  function quadraticSign(a, b) {
    const sign = compareFractions(a, fraction(0n));
    const rootSign = compareFractions(b, fraction(0n));
    if (sign === 0 || rootSign === 0 || sign === rootSign) return sign || rootSign;
    const aSquare = fraction(a.numerator ** 2n, a.denominator ** 2n);
    const bSquare = fraction(2n * b.numerator ** 2n, b.denominator ** 2n);
    return sign * compareFractions(aSquare, bSquare);
  }

  function componentSign(value, at) {
    if (isExact(value)) return compareFractions(value, fraction(0n));
    if (!value.radicals) return Math.sign(asNumber(value, at));

    // Compare the signs of A and B in A + B sqrt(3), with A and B in Q(sqrt(2)).
    const [a, b, c, d] = value.radicals;
    const sign = quadraticSign(a, b);
    const rootSign = quadraticSign(c, d);
    if (sign === 0 || rootSign === 0 || sign === rootSign) return sign || rootSign;
    const zero = fraction(0n);
    const square = (constant, root) => {
      const terms = radicalValue([constant, root, zero, zero]);
      return multiplyRadicals(terms, terms, at);
    };
    const scaled = multiplyRadicals(fraction(3n), square(c, d), at);
    const [constant, root] = radicalTerms(radicalOperator("-", square(a, b), scaled, at));
    return sign * quadraticSign(constant, root);
  }

  function complexOperator(operator, left, right, at, context) {
    const { real: a, imaginary: b } = complexParts(left);
    const { real: c, imaginary: d } = complexParts(right);
    const op = (symbol, x, y) => applyOperator(symbol, x, y, at, context);
    if (operator === "+" || operator === "-") return complexValue(op(operator, a, c), op(operator, b, d));
    if (operator === "*") return complexValue(op("-", op("*", a, c), op("*", b, d)), op("+", op("*", a, d), op("*", b, c)));
    if (isZero(d)) return complexValue(op("/", a, c), op("/", b, c));
    if (isZero(c)) return complexValue(op("/", b, d), negate(op("/", a, d), at));
    if (![a, b, c, d].every(isExactComponent)) {
      const x = asNumber(c, at), y = asNumber(d, at);
      const scale = Math.max(Math.abs(x), Math.abs(y));
      const u = x / scale, v = y / scale;
      const real = asNumber(a, at) / scale, imaginary = asNumber(b, at) / scale;
      const denominator = u * u + v * v;
      return complexValue(approximate((real * u + imaginary * v) / denominator, at),
        approximate((imaginary * u - real * v) / denominator, at));
    }
    const denominator = op("+", op("*", c, c), op("*", d, d));
    return complexValue(op("/", op("+", op("*", a, c), op("*", b, d)), denominator),
      op("/", op("-", op("*", b, c), op("*", a, d)), denominator));
  }

  function powerBySquaring(base, exponent, at, exponentAt, context) {
    const power = integer(realComponent(exponent, exponentAt), exponentAt);
    if (isZero(base) && power === 0n) throw new FormulaError("0 hoch 0 ist undefiniert", at);
    if (absolute(power) > maxPowerDigits) throw new FormulaError("Potenz außerhalb des Rechenbereichs", exponentAt);
    const one = fraction(1n);
    let factor = power < 0n ? applyOperator("/", one, base, at, context) : base;
    let result = base.complex ? complexValue(one, fraction(0n)) : one;
    const multiply = (a, b) => {
      const value = applyOperator("*", a, b, at, context);
      const { real, imaginary } = complexParts(value);
      for (const component of [real, imaginary]) {
        if (!isExactComponent(component)) continue;
        const tooLarge = radicalTerms(component).some(term =>
          BigInt(absolute(term.numerator).toString().length) > maxPowerDigits ||
          BigInt(term.denominator.toString().length) > maxPowerDigits);
        if (tooLarge) throw new FormulaError("Potenz außerhalb des Rechenbereichs", exponentAt);
      }
      return value;
    };
    for (let remaining = absolute(power); remaining > 0n; remaining >>= 1n) {
      if (remaining & 1n) result = multiply(result, factor);
      if (remaining > 1n) factor = multiply(factor, factor);
    }
    return result;
  }

  function complexMagnitude(value, at, context) {
    const { real, imaginary } = complexParts(value);
    if (isZero(imaginary)) return componentSign(real, at) < 0 ? negate(real, at) : real;
    if (isZero(real)) return componentSign(imaginary, at) < 0 ? negate(imaginary, at) : imaginary;
    if (!isExactComponent(real) || !isExactComponent(imaginary)) {
      return approximate(Math.hypot(asNumber(real, at), asNumber(imaginary, at)), at);
    }
    const square = component => applyOperator("*", component, component, at, context);
    return rootValue(applyOperator("+", square(real), square(imaginary), at, context), 2n, at, true);
  }

  function complexArgument(value, at, context) {
    const { real, imaginary } = complexParts(value);
    if (isZero(real) && isZero(imaginary)) throw new FormulaError("Das Argument von 0 ist undefiniert", at);
    const angle = magnitude => ({ angle: magnitude, unit: "rad" });
    if (isExactComponent(real) && isExactComponent(imaginary)) {
      const re = componentSign(real, at);
      const im = componentSign(imaginary, at);
      if (im === 0) return angle(piValue(fraction(re < 0 ? 1n : 0n)));
      if (re === 0) return angle(piValue(fraction(BigInt(im), 2n)));
      const reSquare = applyOperator("*", real, real, at, context);
      const imSquare = applyOperator("*", imaginary, imaginary, at, context);
      const squaredTangent = [
        [fraction(1n, 3n), 2n], [fraction(1n), 3n], [fraction(3n), 4n],
        [radicalValue([fraction(7n), fraction(0n), fraction(-4n), fraction(0n)]), 1n],
        [radicalValue([fraction(7n), fraction(0n), fraction(4n), fraction(0n)]), 5n],
      ];
      for (const [ratio, twelfths] of squaredTangent) {
        const comparison = applyOperator("*", reSquare, ratio, at, context);
        if (isZero(applyOperator("-", imSquare, comparison, at, context))) {
          return angle(piValue(fraction(BigInt(im) * (re > 0 ? twelfths : 12n - twelfths), 12n)));
        }
      }
    }
    return angle(approximate(Math.atan2(asNumber(imaginary, at), asNumber(real, at)), at));
  }

  function standardSine(turn) {
    const steps = turn.numerator * 12n;
    if (steps % turn.denominator !== 0n) return null;
    const wrapped = (steps / turn.denominator % 24n + 24n) % 24n;
    const half = wrapped % 12n;
    const reduced = Number(half > 6n ? 12n - half : half);
    const sign = wrapped < 12n ? 1n : -1n;
    const halfSign = fraction(sign, 2n);
    return [
      fraction(0n),
      radicalValue([fraction(0n), fraction(-sign, 4n), fraction(0n), fraction(sign, 4n)]),
      halfSign,
      standardRadical(1, halfSign),
      standardRadical(2, halfSign),
      radicalValue([fraction(0n), fraction(sign, 4n), fraction(0n), fraction(sign, 4n)]),
      fraction(sign),
    ][reduced];
  }

  function complexFromPolar([radius, angle], [radiusAt, angleAt], context) {
    const magnitude = realComponent(radius, radiusAt);
    if (componentSign(magnitude, radiusAt) < 0) throw new FormulaError("Der Betrag muss mindestens 0 sein", radiusAt);
    if (isZero(magnitude)) return complexValue(magnitude, fraction(0n));

    const argument = realComponent(angle, angleAt);
    const turn = exactAngles(argument, context.angleUnit);
    const sin = turn ? standardSine(turn) : null;
    if (sin !== null) {
      const cos = standardSine(fraction(2n * turn.numerator + turn.denominator, 2n * turn.denominator));
      return complexValue(applyOperator("*", magnitude, cos, radiusAt, context),
        applyOperator("*", magnitude, sin, radiusAt, context));
    }
    const radians = asNumber(angleIn(argument.angle ?? argument, argument.unit ?? context.angleUnit, "rad", angleAt), angleAt);
    return complexValue(applyOperator("*", magnitude, approximate(Math.cos(radians), angleAt), radiusAt, context),
      applyOperator("*", magnitude, approximate(Math.sin(radians), angleAt), radiusAt, context));
  }

  function integerPower(base, exponent, at) {
    if (isZero(base)) {
      if (exponent === 0n) throw new FormulaError("0 hoch 0 ist undefiniert", at);
      if (exponent < 0n) throw new FormulaError("Division durch 0", at);
      return fraction(0n);
    }
    if (exponent === 0n) return fraction(1n);
    if (!isExact(base)) return approximate(asNumber(base, at) ** Number(exponent), at);
    if (base.denominator === 1n && absolute(base.numerator) === 1n) {
      return fraction(exponent % 2n === 0n ? 1n : base.numerator);
    }

    const digits = BigInt(Math.max(absolute(base.numerator).toString().length, base.denominator.toString().length));
    if (digits * absolute(exponent) > maxPowerDigits) {
      throw new FormulaError("Potenz außerhalb des Rechenbereichs", at);
    }
    const power = absolute(exponent);
    const n = base.numerator ** power;
    const d = base.denominator ** power;
    return exponent < 0n ? fraction(d, n) : fraction(n, d);
  }

  function perfectRoot(value, degree) {
    if (value <= 1n) return value;

    const bits = BigInt(value.toString(2).length);
    if (degree >= bits) return null;

    let low = 1n;
    let high = 1n << ((bits + degree - 1n) / degree);
    while (low <= high) {
      const middle = (low + high) / 2n;
      const power = middle ** degree;
      if (power === value) return middle;
      if (power < value) low = middle + 1n;
      else high = middle - 1n;
    }
    return null;
  }

  function exactRationalRoot(value, degree, exactRadicals) {
    const n = perfectRoot(absolute(value.numerator), degree);
    const d = perfectRoot(value.denominator, degree);
    if (n !== null && d !== null) return fraction(value.numerator < 0n ? -n : n, d);
    if (exactRadicals && degree === 2n) {
      for (let index = 1; index < radicalBasis.length; index++) {
        const squared = fraction(value.numerator, value.denominator * radicalBasis[index]);
        const a = perfectRoot(squared.numerator, 2n);
        const b = perfectRoot(squared.denominator, 2n);
        if (a !== null && b !== null) return standardRadical(index, fraction(a, b));
      }
    }
    return null;
  }

  function rootValue(value, degree, at, exactRadicals = false) {
    value = realComponent(value, at);
    const negative = isExact(value) ? value.numerator < 0n : asNumber(value, at) < 0;
    if (negative && degree % 2n === 0n) {
      throw new FormulaError("Gerade Wurzel aus einer negativen Zahl", at);
    }

    if (isExact(value)) {
      const exact = exactRationalRoot(value, degree, exactRadicals);
      if (exact !== null) return exact;
    }

    const root = Math.abs(asNumber(value, at)) ** (1 / Number(degree));
    return approximate(negative ? -root : root, at);
  }

  function powerValue(base, exponent, baseAt, exponentAt, context) {
    exponent = realComponent(exponent, exponentAt);
    if (base.complex || (base.radicals && isExact(exponent) && exponent.denominator === 1n)) {
      return powerBySquaring(base, exponent, baseAt, exponentAt, context);
    }
    if (isExact(exponent)) {
      if (exponent.denominator === 1n) return integerPower(base, exponent.numerator, exponentAt);
      return integerPower(rootValue(base, exponent.denominator, baseAt), exponent.numerator, exponentAt);
    }
    const value = asNumber(base, baseAt);
    const power = asNumber(exponent, exponentAt);
    if (value < 0) throw new FormulaError("Potenz mit negativem Grundwert", baseAt);
    if (value === 0 && power <= 0) {
      throw new FormulaError(power === 0 ? "0 hoch 0 ist undefiniert" : "Division durch 0", baseAt);
    }
    return approximate(value ** power, exponentAt);
  }

  function checkedWord(word, at) {
    if (word < -wordLimit || word >= wordLimit) {
      throw new FormulaError("Überlauf. Erlaubt sind Ganzzahlen von −2147483648 bis 2147483647", at);
    }
    return { word };
  }

  function signedWord(word) {
    return { word: BigInt.asIntN(wordBits, word) };
  }

  function requireWord(value, at) {
    if (!isWord(value)) throw new FormulaError("Hier ist eine Basis-N-Ganzzahl nötig", at);
    return value.word;
  }

  function invalidDigit(digit, radix, at) {
    return new FormulaError("Ziffer " + digit + " ist in Basis " + radix + " ungültig", at);
  }

  function readWord(digits, radix, at, negateLiteral = false) {
    const base = BigInt(radix);
    const limit = radix === 10 ? wordLimit - (negateLiteral ? 0n : 1n) : 2n * wordLimit - 1n;
    let magnitude = 0n;
    for (let index = 0; index < digits.length; index++) {
      const digit = digits[index];
      const digitAt = position(at.row, at.offset + index);
      const value = Number.parseInt(digit, 16);
      if (!isBaseDigitKey(digit) || value >= radix) throw invalidDigit(digit, radix, digitAt);
      magnitude = magnitude * base + BigInt(value);
      if (magnitude > limit) throw new FormulaError("Die Zahl liegt außerhalb des 32-Bit-Bereichs", digitAt);
    }
    if (radix === 10) return checkedWord(negateLiteral ? -magnitude : magnitude, at);
    return signedWord(magnitude);
  }

  function wordOperation(operator, left, right, at) {
    const a = requireWord(left, at);
    const b = requireWord(right, at);
    switch (operator) {
      case "+": return checkedWord(a + b, at);
      case "-": return checkedWord(a - b, at);
      case "*": return checkedWord(a * b, at);
      case "/":
        if (b === 0n) throw new FormulaError("Division durch 0", at);
        return checkedWord(a / b, at);
      case "AND": return signedWord(a & b);
      case "OR": return signedWord(a | b);
      case "XOR": return signedWord(a ^ b);
      case "XNOR": return signedWord(~(a ^ b));
      default: throw new FormulaError("Unbekannte Basis-N-Operation", at);
    }
  }

  function baseDigitEnd(items, start) {
    const radix = items[start].radix;
    let end = start + 1;
    while (isBaseDigit(items[end]) && items[end].radix === radix) end++;
    return end;
  }

  function baseNumberTex(digits, radix) {
    const numeral = radix === 16 ? "\\mathrm{" + digits + "}" : "{" + digits + "}";
    return numeral + "_{" + radix + "}";
  }

  function wordTex(word, radix) {
    const magnitude = radix === 10 ? absolute(word) : BigInt.asUintN(wordBits, word);
    const sign = radix === 10 && word < 0n ? "-" : "";
    return sign + baseNumberTex(magnitude.toString(radix).toUpperCase(), radix);
  }

  const vectorValue = components => ({ vector: components });
  const vectorFromComponents = (values, places) =>
    vectorValue(values.map((value, index) => requireRealComponent(value, places[index])));
  const vectorSlots = ["VctA", "VctB", "VctC", "VctD"];
  const vectorGroup = "Vektoren";
  const vectorOnly = { calculationMode: "vector" };

  function requireVector(value, at) {
    if (value.vector) return value.vector;
    throw new FormulaError("Hier ist ein Vektor nötig", at);
  }

  function requireRealComponent(value, at) {
    if (value.matrix || value.vector || value.equation || value.check || value.distribution || value.valueTable || isWord(value)) {
      throw new FormulaError("Hier ist eine reelle Zahl nötig", at);
    }
    return realComponent(value, at);
  }

  function matchingVectors(left, right, leftAt, rightAt) {
    const a = requireVector(left, leftAt);
    const b = requireVector(right, rightAt);
    if (a.length !== b.length) throw new FormulaError("Die Vektoren müssen gleich viele Komponenten haben", rightAt);
    return [a, b];
  }

  function dotProduct(a, b, at, context) {
    return a.reduce((sum, component, index) =>
      applyOperator("+", sum, applyOperator("*", component, b[index], at, context), at, context), fraction(0n));
  }

  function crossProduct(a, b, at, context) {
    const component = (i, j) => applyOperator("-",
      applyOperator("*", a[i], b[j], at, context),
      applyOperator("*", a[j], b[i], at, context), at, context);
    const z = component(0, 1);
    // Two planar vectors are embedded in three dimensions with zero z components.
    return vectorValue(a.length === 2 ? [fraction(0n), fraction(0n), z] : [component(1, 2), component(2, 0), z]);
  }

  function vectorOperator(operator, left, right, leftAt, rightAt, context) {
    if (operator === "dot" || operator === "cross" || operator === "+" || operator === "-" || (operator === "*" && left.vector && right.vector)) {
      const [a, b] = matchingVectors(left, right, leftAt, rightAt);
      if (operator === "cross") return crossProduct(a, b, rightAt, context);
      if (operator === "dot" || operator === "*") return dotProduct(a, b, rightAt, context);
      return vectorValue(a.map((component, index) => applyOperator(operator, component, b[index], rightAt, context)));
    }
    if (operator === "/" && right.vector) throw new FormulaError("Der Divisor muss eine reelle Zahl sein", rightAt);
    const vector = left.vector ?? right.vector;
    const scalarAt = left.vector ? rightAt : leftAt;
    const scalar = requireRealComponent(left.vector ? right : left, scalarAt);
    return vectorValue(vector.map(component => applyOperator(operator, component, scalar, scalarAt, context)));
  }

  function vectorMagnitude(value, at, context) {
    const components = requireVector(value, at);
    const nonzero = components.filter(component => !isZero(component));
    if (nonzero.length === 1) {
      const component = nonzero[0];
      return componentSign(component, at) < 0 ? negate(component, at) : component;
    }
    if (components.every(isExactComponent)) {
      return rootValue(dotProduct(components, components, at, context), 2n, at, true);
    }
    return approximate(Math.hypot(...components.map(component => asNumber(component, at))), at);
  }

  function normalizeVector(value, at, context) {
    const components = requireVector(value, at);
    if (components.every(isZero)) throw new FormulaError("Ein Nullvektor lässt sich nicht normieren", at);
    const length = vectorMagnitude(value, at, context);
    return vectorValue(components.map(component => applyOperator("/", component, length, at, context)));
  }

  function vectorAngle(left, right, [leftAt, rightAt], context) {
    const [a, b] = matchingVectors(left, right, leftAt, rightAt);
    const angle = magnitude => ({ angle: magnitude, unit: "rad" });
    if (a.every(isZero)) throw new FormulaError("Der Winkel mit dem Nullvektor ist undefiniert", leftAt);
    if (b.every(isZero)) throw new FormulaError("Der Winkel mit dem Nullvektor ist undefiniert", rightAt);

    if (a.every(isExactComponent) && b.every(isExactComponent)) {
      const dot = dotProduct(a, b, rightAt, context);
      if (isZero(dot)) return angle(piValue(fraction(1n, 2n)));
      if (crossProduct(a, b, rightAt, context).vector.every(isZero)) {
        return angle(piValue(fraction(componentSign(dot, rightAt) < 0 ? 1n : 0n)));
      }
    }

    // Scale each vector before using atan2 to preserve small angles and avoid overflow in the products.
    const scaled = (components, at) => {
      const values = components.map(component => asNumber(component, at));
      const scale = Math.max(...values.map(Math.abs));
      return values.map(value => value / scale);
    };
    const [x, y, z = 0] = scaled(a, leftAt);
    const [u, v, w = 0] = scaled(b, rightAt);
    const dot = x * u + y * v + z * w;
    const area = Math.hypot(y * w - z * v, z * u - x * w, x * v - y * u);
    return angle(approximate(Math.atan2(area, dot), rightAt));
  }

  function vectorTex(parts, linear) {
    return linear ? parentheses(parts.join(";\\,")) : "\\begin{pmatrix}" + parts.join("\\\\") + "\\end{pmatrix}";
  }

  const matrixValue = rows => ({ matrix: rows });
  const matrixSlots = ["MatA", "MatB", "MatC", "MatD"];
  const matrixGroup = "Matrizen";
  const matrixOnly = { calculationMode: "matrix" };
  const matrixSizes = [1, 2, 3, 4];
  const matrixCommand = (rows, columns) => "matrix" + rows + "x" + columns;

  function requireMatrix(value, at) {
    if (value.matrix) return value.matrix;
    throw new FormulaError("Hier ist eine Matrix nötig", at);
  }

  function squareMatrix(value, at) {
    const rows = requireMatrix(value, at);
    if (rows.length !== rows[0].length) throw new FormulaError("Hier ist eine quadratische Matrix nötig", at);
    return rows;
  }

  function matrixOperator(operator, left, right, leftAt, rightAt, context) {
    const op = (symbol, a, b) => applyOperator(symbol, a, b, rightAt, context);
    if (operator === "+" || operator === "-") {
      const a = requireMatrix(left, leftAt);
      const b = requireMatrix(right, rightAt);
      if (a.length !== b.length || a[0].length !== b[0].length) {
        throw new FormulaError("Die Matrizen müssen dieselbe Größe haben", rightAt);
      }
      return matrixValue(a.map((row, i) => row.map((entry, j) => op(operator, entry, b[i][j]))));
    }
    if (operator === "*" && left.matrix && right.matrix) {
      const a = left.matrix;
      const b = right.matrix;
      if (a[0].length !== b.length) {
        throw new FormulaError("Die Spaltenzahl links muss der Zeilenzahl rechts entsprechen", rightAt);
      }
      const columns = transposeMatrix(b);
      return matrixValue(a.map(row => columns.map(column => dotProduct(row, column, rightAt, context))));
    }
    if (operator === "/" && right.matrix) throw new FormulaError("Der Divisor muss eine reelle Zahl sein", rightAt);
    const scalar = requireRealComponent(left.matrix ? right : left, left.matrix ? rightAt : leftAt);
    return matrixValue((left.matrix ?? right.matrix).map(row => row.map(entry => op(operator, entry, scalar))));
  }

  function identityMatrix(size) {
    return matrixValue(Array.from({ length: size }, (_, i) =>
      Array.from({ length: size }, (_, j) => fraction(i === j ? 1n : 0n))));
  }

  function transposeMatrix(rows) {
    return rows[0].map((_, column) => rows.map(row => row[column]));
  }

  function eliminateMatrix(rows, operation, at, context) {
    const columns = rows[0].length;
    const exact = rows.every(row => row.every(isExactComponent));
    const zero = exact ? fraction(0n) : approximate(0, at);
    const one = exact ? fraction(1n) : approximate(1, at);
    const inverse = operation === "inverse";
    const determinant = operation === "determinant";
    const reduceAbove = inverse || operation === "reduced";
    const identity = inverse ? identityMatrix(rows.length).matrix : null;
    const scales = exact ? null : rows.map(row => Math.max(...row.map(value => Math.abs(asNumber(value, at)))));
    const working = rows.map((row, index) => {
      const entries = exact ? row.slice() : row.map(value => approximate(asNumber(value, at), at));
      return inverse ? entries.concat(identity[index]) : entries;
    });
    const op = (symbol, a, b) => applyOperator(symbol, a, b, at, context);
    let pivotRow = 0;
    let product = one;
    for (let column = 0; column < columns && pivotRow < rows.length; column++) {
      let selected = -1;
      let best = 32 * Number.EPSILON;
      for (let row = pivotRow; row < rows.length; row++) {
        const entry = working[row][column];
        if (exact) {
          if (!isZero(entry)) {
            selected = row;
            break;
          }
        } else {
          const score = scales[row] ? Math.abs(asNumber(entry, at)) / scales[row] : 0;
          if (score > best) {
            best = score;
            selected = row;
          }
        }
      }
      if (selected < 0) {
        for (let row = pivotRow; row < rows.length; row++) working[row][column] = zero;
        continue;
      }

      if (selected !== pivotRow) {
        [working[selected], working[pivotRow]] = [working[pivotRow], working[selected]];
        if (scales) [scales[selected], scales[pivotRow]] = [scales[pivotRow], scales[selected]];
        if (determinant) product = negate(product, at);
      }

      const pivot = working[pivotRow][column];
      if (determinant) {
        product = op("*", product, pivot);
      } else {
        for (let j = column + 1; j < working[pivotRow].length; j++) {
          working[pivotRow][j] = op("/", working[pivotRow][j], pivot);
        }
        working[pivotRow][column] = one;
      }

      for (let row = reduceAbove ? 0 : pivotRow + 1; row < rows.length; row++) {
        if (row === pivotRow || isZero(working[row][column])) continue;
        const factor = determinant ? op("/", working[row][column], pivot) : working[row][column];
        for (let j = column + 1; j < working[row].length; j++) {
          working[row][j] = op("-", working[row][j], op("*", factor, working[pivotRow][j]));
        }
        working[row][column] = zero;
      }
      pivotRow++;
    }

    if (determinant) return pivotRow === rows.length ? product : zero;
    if (!inverse) return matrixValue(working);
    if (pivotRow !== rows.length) throw new FormulaError("Die Matrix ist singulär", at);
    return matrixValue(working.map(row => row.slice(columns)));
  }

  function matrixPower(value, exponent, at, exponentAt, context) {
    const rows = squareMatrix(value, at);
    const power = integer(exponent, exponentAt);
    if (absolute(power) > maxPowerDigits) throw new FormulaError("Potenz außerhalb des Rechenbereichs", exponentAt);
    let base = power < 0n ? eliminateMatrix(rows, "inverse", at, context) : value;
    let result = identityMatrix(rows.length);
    const multiply = (a, b) => {
      const product = matrixOperator("*", a, b, at, at, context);
      for (const component of product.matrix.flat()) {
        if (!isExactComponent(component)) continue;
        const tooLarge = radicalTerms(component).some(term =>
          BigInt(absolute(term.numerator).toString().length) > maxPowerDigits ||
          BigInt(term.denominator.toString().length) > maxPowerDigits);
        if (tooLarge) throw new FormulaError("Potenz außerhalb des Rechenbereichs", exponentAt);
      }
      return product;
    };
    for (let remaining = absolute(power); remaining > 0n; remaining >>= 1n) {
      if (remaining & 1n) result = multiply(result, base);
      if (remaining > 1n) base = multiply(base, base);
    }
    return result;
  }

  function matrixTex(rows, linear) {
    if (linear) return parentheses(rows.map(row => parentheses(row.join(";\\,"))).join(";\\,"));
    return "\\begin{pmatrix}" + rows.map(row => row.join("&")).join("\\\\") + "\\end{pmatrix}";
  }

  function matrixRows(values, columns) {
    return Array.from({ length: values.length / columns }, (_, index) =>
      values.slice(index * columns, (index + 1) * columns));
  }

  const equationGroup = "Gleichungen und Funktionen";
  const coefficientModes = new Set(["equation", "inequality", "ratio"]);
  const gridModes = new Set([...coefficientModes, "check", "distribution", "table"]);
  const ratioForms = {
    numerator: { label: "x im Zähler", third: "d" },
    denominator: { label: "x im Nenner", third: "c" },
  };
  const inequalityComparisons = {
    "<": { tex: "<", label: "Kleiner als", positive: false, inclusive: false },
    "≤": { tex: "\\le", label: "Kleiner oder gleich", positive: false, inclusive: true },
    ">": { tex: ">", label: "Größer als", positive: true, inclusive: false },
    "≥": { tex: "\\ge", label: "Größer oder gleich", positive: true, inclusive: true },
  };
  const uncertainBoundaries = "Die Intervallgrenzen lassen sich numerisch nicht sicher trennen.";
  const equationTypes = { linear: "Lineares Gleichungssystem", polynomial: "Polynomgleichung" };
  const equationTolerance = 1e-12;

  function ratioTex(type, [a, b, third]) {
    const colon = "\\mathbin{:}";
    return a + colon + b + "=" + (type === "numerator" ? "x" + colon + third : third + colon + "x");
  }

  function equationTex(equation, parts) {
    const { type, size } = equation;
    if (Object.hasOwn(ratioForms, type)) {
      return ratioTex(type, parts.map((part, i) => isSimple(equation.fields[i]) ? part : parentheses(part)));
    }
    if (type === "polynomial") {
      const inequality = equation.comparison !== undefined;
      const terms = parts.map((part, index) => {
        const power = size - index;
        const variable = power === 0 ? "" : power === 1 ? "x" : "x^{" + power + "}";
        const items = equation.fields[index].items;
        const negativeNumber = inequality && items.length > 1 && items[0] === "-" && items.slice(1).every(isNumberPart);
        const plain = inequality && (negativeNumber || items.every(isNumberPart));
        const prefix = index > 0 && !negativeNumber ? "+" : "";
        const coefficient = plain ? part + (items.length === 0 && variable ? " " : "") : parentheses(part);
        return prefix + coefficient + variable;
      });
      const relation = inequality ? inequalityComparisons[equation.comparison].tex : "=";
      return terms.join("") + relation + "0";
    }
    const header = [...Array.from({ length: size }, (_, i) => "x_{" + (i + 1) + "}"), "b"];
    const rows = [header, ...matrixRows(parts, size + 1)];
    return "\\left[\\begin{array}{" + "r".repeat(size) + "|r}" +
      rows.map(row => row.join("&")).join("\\\\") + "\\end{array}\\right]";
  }

  function evaluateEquation(node, context, at) {
    const mode = Object.hasOwn(ratioForms, node.type) ? "ratio" : node.comparison === undefined ? "equation" : "inequality";
    if (!canUseKey(mode, context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
    if (mode === "inequality" && (node.type !== "polynomial" || !Object.hasOwn(inequalityComparisons, node.comparison))) {
      throw new FormulaError("Wähle ein gültiges Vergleichszeichen für das Polynom", at);
    }
    if (node.parent.owner || node.parent.items.length !== 1) {
      throw new FormulaError("Das Koeffizientenraster muss allein stehen", at);
    }
    const positions = node.fields.map(row => position(row));
    const entered = node.fields.map((row, i) =>
      requireRealComponent(scalarValue(evaluateRow(row, context), positions[i], context), positions[i]));
    const approximateInput = entered.some(value => !isExactComponent(value));
    // Work on the represented coefficients to avoid further roundoff during the solve.
    const coefficients = entered.map((value, i) => isExactComponent(value) ? value : numericFraction(value, positions[i]));
    const first = positions[0];
    let result;
    if (mode === "ratio") result = solveRatio(node.type, coefficients, positions, context);
    else if (mode === "inequality") result = solveInequality(coefficients, node.comparison, first, context, approximateInput);
    else if (node.type === "linear") result = solveLinearSystem(matrixRows(coefficients, node.columns), first, context);
    else result = solvePolynomial(coefficients, first, context, approximateInput);
    return { equation: { ...result, type: node.type, approximateInput } };
  }

  function solveRatio(type, [a, b, third], [aAt, bAt, thirdAt], context) {
    if (isZero(b)) throw new FormulaError("Der Nenner b muss von 0 verschieden sein", bAt);
    if (type === "numerator") {
      if (isZero(third)) throw new FormulaError("Der Nenner d muss von 0 verschieden sein", thirdAt);
      const quotient = applyOperator("/", a, b, bAt, context);
      return { status: "unique", value: applyOperator("*", quotient, third, thirdAt, context) };
    }
    const zeroA = isZero(a);
    const zeroC = isZero(third);
    if (zeroA || zeroC) return { status: zeroA && zeroC ? "nonzero" : "inconsistent" };

    const quotient = applyOperator("/", third, a, aAt, context);
    return { status: "unique", value: applyOperator("*", quotient, b, bAt, context) };
  }

  function solveLinearSystem(rows, at, context) {
    const size = rows.length;
    const reduced = eliminateMatrix(rows, "reduced", at, context).matrix;
    const pivots = reduced.map(row => row.findIndex(entry => !isZero(entry)));
    if (pivots.includes(size)) return { status: "inconsistent" };

    const free = rows.flatMap((_, column) => pivots.includes(column) ? [] : [column]);
    const variables = rows.map((_, column) => {
      const pivot = pivots.indexOf(column);
      if (pivot < 0) return { parameter: free.indexOf(column) + 1 };
      const row = reduced[pivot];
      return { constant: row[size], terms: free.map(index => negate(row[index], at)) };
    });
    return { status: free.length ? "family" : "unique", variables, free };
  }

  function dividePolynomial(dividend, divisor, op) {
    const quotient = [];
    let remainder = dividend.slice();
    while (remainder.length >= divisor.length) {
      const factor = op("/", remainder[0], divisor[0]);
      quotient.push(factor);
      remainder = remainder.slice(1).map((value, i) => i + 1 < divisor.length
        ? op("-", value, op("*", factor, divisor[i + 1])) : value);
      // Keep zero coefficients in the quotient, including trailing zeros.
      while (remainder.length && isZero(remainder[0])) {
        if (remainder.length >= divisor.length) quotient.push(fraction(0n));
        remainder.shift();
      }
    }
    return { quotient, remainder };
  }

  function polynomialGcd(left, right, op) {
    while (right.length > 1) {
      [left, right] = [right, dividePolynomial(left, right, op).remainder];
    }
    if (right.length === 1) return [fraction(1n)];
    return left.map(value => op("/", value, left[0]));
  }

  function polynomialDerivative(polynomial, op) {
    const degree = polynomial.length - 1;
    return polynomial.slice(0, -1).map((value, i) => op("*", value, fraction(BigInt(degree - i))));
  }

  function polynomialFactors(polynomial, op) {
    let repeated = polynomialGcd(polynomial, polynomialDerivative(polynomial, op), op);
    let remaining = dividePolynomial(polynomial, repeated, op).quotient;
    const factors = [];
    for (let multiplicity = 1; remaining.length > 1; multiplicity++) {
      const common = polynomialGcd(remaining, repeated, op);
      const factor = dividePolynomial(remaining, common, op).quotient;
      if (factor.length > 1) factors.push({ factor, multiplicity });
      remaining = common;
      repeated = dividePolynomial(repeated, common, op).quotient;
    }
    return factors;
  }

  function quadraticSolutions([a, b, c], op, at) {
    const center = op("/", negate(b, at), op("*", fraction(2n), a));
    const product = op("/", c, a);
    const square = op("-", op("*", center, center), product);
    const imaginary = componentSign(square, at) < 0;
    const radicand = imaginary ? negate(square, at) : square;
    if (!isExact(radicand)) return null;
    const root = exactRationalRoot(radicand, 2n, true);
    return [-1, 1].map(sign => {
      if (root === null) return { formula: { center, radicand, sign, imaginary, product } };
      const term = sign < 0 ? negate(root, at) : root;
      return imaginary ? complexValue(center, term) : op("+", center, term);
    });
  }

  function scaledPolynomial(coefficients, op, at) {
    const monic = coefficients.map(value => op("/", value, coefficients[0]));
    let order = -Infinity;
    for (let i = 1; i < monic.length; i++) {
      const coefficient = monic[i];
      if (isZero(coefficient)) continue;
      const [mantissa, exponent = "0"] = isExact(coefficient)
        ? formatDecimal(coefficient).split("e") : String(asNumber(coefficient, at)).split("e");
      order = Math.max(order, (Math.log10(Math.abs(Number(mantissa))) + Number(exponent)) / i);
    }
    order = order === -Infinity ? 0 : Math.ceil(order);
    const scale = Number("1e" + order);
    if (!scale || !Number.isFinite(scale)) throw new FormulaError("Nullstellen außerhalb des Rechenbereichs", at);
    const terms = monic.map((value, i) => asNumber(op("/", value, decimalFraction("1e" + (order * i))), at));
    return { scale, terms };
  }

  const multiplyPair = ([a, b], [c, d]) => [a * c - b * d, a * d + b * c];

  function dividePair([a, b], [c, d]) {
    const scale = Math.max(Math.abs(c), Math.abs(d));
    const u = c / scale, v = d / scale;
    const denominator = u * u + v * v;
    return [(a / scale * u + b / scale * v) / denominator, (b / scale * u - a / scale * v) / denominator];
  }

  function polynomialSample(terms, point) {
    let value = [terms[0], 0];
    let slope = [0, 0];
    let bound = Math.abs(terms[0]);
    const radius = Math.hypot(...point);
    for (let i = 1; i < terms.length; i++) {
      slope = multiplyPair(slope, point);
      slope[0] += value[0];
      slope[1] += value[1];
      value = multiplyPair(value, point);
      value[0] += terms[i];
      bound = bound * radius + Math.abs(terms[i]);
    }
    const error = Math.hypot(...value);
    return { value, slope, residual: error === 0 ? 0 : error / bound };
  }

  function approximatePolynomialRoots(coefficients, op, at) {
    const { scale, terms } = scaledPolynomial(coefficients, op, at);
    const degree = terms.length - 1;
    // Aberth iteration separates the simultaneous Newton updates.
    for (let attempt = 0; attempt < 4; attempt++) {
      let points = Array.from({ length: degree }, (_, i) => {
        const angle = 2 * Math.PI * (i + 0.17 + attempt * 0.21) / degree;
        return [1.5 * Math.cos(angle), 1.5 * Math.sin(angle)];
      });
      for (let iteration = 0; iteration < 220; iteration++) {
        const corrections = points.map(([x, y], i) => {
          const { value, slope } = polynomialSample(terms, points[i]);
          const [real, imaginary] = dividePair(value, slope);
          let sumReal = 0, sumImaginary = 0;
          for (let j = 0; j < degree; j++) {
            if (i === j) continue;
            const [u, v] = dividePair([1, 0], [x - points[j][0], y - points[j][1]]);
            sumReal += u;
            sumImaginary += v;
          }
          const [u, v] = multiplyPair([real, imaginary], [sumReal, sumImaginary]);
          return dividePair([real, imaginary], [1 - u, -v]);
        });
        if (corrections.some(correction => !correction.every(Number.isFinite))) break;
        points = points.map(([x, y], i) => [x - corrections[i][0], y - corrections[i][1]]);
        if (!corrections.every((step, i) => Math.hypot(...step) <= 64 * Number.EPSILON * Math.hypot(...points[i]))) continue;
        // Real roots can retain a small imaginary part after floating-point iteration.
        const roots = points.map(([x, y]) => Math.abs(y) <= 64 * Number.EPSILON * Math.abs(x) &&
          polynomialSample(terms, [x, 0]).residual <= equationTolerance ? [x, 0] : [x, y]);
        if (roots.every(point => polynomialSample(terms, point).residual <= equationTolerance)) {
          return roots.map(([x, y]) => [x * scale, y * scale]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
        }
      }
    }
    throw new FormulaError("Die Nullstellenberechnung konvergiert nicht zuverlässig", at);
  }

  function recoverRationalRoot(estimate, polynomial, op) {
    let remainder = Math.abs(estimate);
    let previousNumerator = 0n, numerator = 1n;
    let previousDenominator = 1n, denominator = 0n;
    for (let step = 0; step < 32 && Number.isFinite(remainder); step++) {
      const integerPart = Math.floor(remainder);
      const digit = BigInt(integerPart);
      [previousNumerator, numerator] = [numerator, digit * numerator + previousNumerator];
      [previousDenominator, denominator] = [denominator, digit * denominator + previousDenominator];
      if (denominator > 100000000n) break;
      const candidate = fraction(estimate < 0 ? -numerator : numerator, denominator);
      if (isZero(polynomial.reduce((value, coefficient) => op("+", op("*", value, candidate), coefficient)))) {
        return candidate;
      }
      remainder = 1 / (remainder - integerPart);
    }
    return null;
  }

  function solveSimplePolynomial(coefficients, op, at) {
    const [a, b, c, d, e] = coefficients;
    const degree = coefficients.length - 1;
    if (degree === 1) return [op("/", negate(b, at), a)];
    if (degree === 2) {
      const solutions = quadraticSolutions(coefficients, op, at);
      if (solutions) return solutions;
    }
    if (isZero(coefficients.at(-1))) {
      return [fraction(0n), ...solveSimplePolynomial(coefficients.slice(0, -1), op, at)];
    }
    if (degree === 4 && isZero(b) && isZero(d)) {
      const squares = quadraticSolutions([a, c, e], op, at);
      if (squares?.every(isExactComponent)) {
        return squares.flatMap(value => solveSimplePolynomial([fraction(1n), fraction(0n), negate(value, at)], op, at));
      }
    }

    const approximations = approximatePolynomialRoots(coefficients, op, at);
    for (const [real, imaginary] of approximations) {
      if (imaginary !== 0) continue;
      const rational = recoverRationalRoot(real, coefficients, op);
      if (rational !== null) {
        const { quotient } = dividePolynomial(coefficients, [fraction(1n), negate(rational, at)], op);
        return [rational, ...solveSimplePolynomial(quotient, op, at)];
      }
    }
    return approximations.map(([real, imaginary]) => imaginary === 0 ? approximate(real, at) :
      complexValue(approximate(real, at), approximate(imaginary, at)));
  }

  function rootPartsAsNumbers(value, at) {
    if (!value.formula) {
      const { real, imaginary } = complexParts(value);
      return [asNumber(real, at), asNumber(imaginary, at)];
    }
    const { center, radicand, sign, imaginary, product } = value.formula;
    const middle = asNumber(center, at);
    const distance = Math.sqrt(asNumber(radicand, at));
    if (imaginary) return [middle, sign * distance];
    const displacement = sign * distance;
    const sum = middle + displacement;
    return [middle * displacement < 0 && Math.abs(sum) < distance / 2
      ? asNumber(product, at) / (middle - displacement) : sum, 0];
  }

  function solvePolynomial(coefficients, at, context, approximateInput) {
    const degree = coefficients.length - 1;
    if (isZero(coefficients[0])) {
      const first = coefficients.findIndex(value => !isZero(value));
      const actual = degree - first;
      const hint = first < 0 ? "Alle Koeffizienten sind 0." : actual >= 2 ? "Wähle Grad " + actual + "." :
        actual === 1 ? "Übrig bleibt eine lineare Gleichung." : "Übrig bleibt ein konstanter Term.";
      throw new FormulaError("Der führende Koeffizient ist 0. " + hint, at);
    }
    const op = (symbol, a, b) => applyOperator(symbol, a, b, at, context);
    const roots = polynomialFactors(coefficients, op).flatMap(({ factor, multiplicity }) =>
      solveSimplePolynomial(factor, op, at).map(value => ({ value, multiplicity, factor })));
    let scaled;
    for (const root of roots) {
      const { real, imaginary } = complexParts(root.value);
      if (!approximateInput && (root.value.formula || [real, imaginary].every(isExactComponent))) continue;
      scaled ??= scaledPolynomial(coefficients, op, at);
      const point = rootPartsAsNumbers(root.value, at).map(value => value / scaled.scale);
      const { residual } = polynomialSample(scaled.terms, point);
      if (!(residual <= equationTolerance)) throw new FormulaError("Die Residuenprüfung der Nullstellen ist fehlgeschlagen", at);
      root.residual = residual;
    }
    const [a, b, c] = coefficients;
    const middle = degree === 2 ? op("/", negate(b, at), op("*", fraction(2n), a)) : null;
    const vertex = middle === null ? null : [middle, op("+", c, op("/", op("*", b, middle), fraction(2n)))];
    return { roots, vertex };
  }

  function countRealPolynomialRoots(factor, op, at) {
    // At infinity each member of the Sturm sequence has the sign of its leading term.
    const sequence = [factor, polynomialDerivative(factor, op)];
    while (sequence.at(-1).length > 1) {
      const { remainder } = dividePolynomial(sequence.at(-2), sequence.at(-1), op);
      if (!remainder.length) break;
      sequence.push(remainder.map(value => negate(value, at)));
    }
    const variations = direction => {
      const signs = sequence.map(terms => componentSign(terms[0], at) *
        (terms.length % 2 === 0 ? direction : 1));
      return signs.slice(1).filter((sign, index) => sign !== signs[index]).length;
    };
    return variations(-1) - variations(1);
  }

  function signWithSquareRoot(offset, radicand, sign, op, at) {
    const offsetSign = componentSign(offset, at);
    if (!sign || !offsetSign || offsetSign === sign) return offsetSign || sign;
    return offsetSign * componentSign(op("-", op("*", offset, offset), radicand), at);
  }

  function compareRealPolynomialRoots(left, right, op, at) {
    const offset = op("-", left.formula?.center ?? left, right.formula?.center ?? right);
    const a = left.formula;
    const b = right.formula;
    if (!a && !b) return componentSign(offset, at);
    if (!a) return signWithSquareRoot(offset, b.radicand, -b.sign, op, at);
    const leftSign = signWithSquareRoot(offset, a.radicand, a.sign, op, at);
    if (!b) return leftSign;
    if (leftSign !== b.sign) return leftSign || -b.sign;

    // Both sides have the same sign, so compare their squares in the exact field.
    const constant = op("-", op("+", op("*", offset, offset), a.radicand), b.radicand);
    const multiplier = op("*", fraction(BigInt(2 * a.sign)), offset);
    const square = op("*", op("*", multiplier, multiplier), a.radicand);
    return leftSign * signWithSquareRoot(constant, square, componentSign(multiplier, at), op, at);
  }

  function polynomialBoundary(root, approximateInput, op, at) {
    const { factor, multiplicity } = root;
    const value = root.value.formula ? root.value : realComponent(root.value, at);
    if (!approximateInput && (value.formula || isExactComponent(value))) {
      return { value, multiplicity, point: value, lower: value, upper: value, numerical: false };
    }

    const point = decimalFraction(String(rootPartsAsNumbers(value, at)[0]));
    const radius = op("*", fraction(absolute(point.numerator), point.denominator),
      decimalFraction(String(equationTolerance)));
    const lower = op("-", point, radius);
    const upper = op("+", point, radius);
    const signAt = x => componentSign(factor.reduce((sum, term) => op("+", op("*", sum, x), term)), at);
    const lowerSign = signAt(lower);
    if (lowerSign !== 0 && lowerSign === signAt(upper)) {
      throw new FormulaError(uncertainBoundaries, at);
    }
    return { value, multiplicity, point, lower, upper, numerical: true };
  }

  function solveInequality(coefficients, comparison, at, context, approximateInput) {
    const { roots } = solvePolynomial(coefficients, at, context, approximateInput);
    const op = (symbol, a, b) => applyOperator(symbol, a, b, at, context);
    const counts = new Map(roots.map(({ factor }) => [factor, 0]));
    const boundaries = [];
    for (const root of roots) {
      const { value, factor } = root;
      if (value.formula?.imaginary || value.complex && !isZero(value.complex.imaginary)) continue;
      counts.set(factor, counts.get(factor) + 1);
      boundaries.push(polynomialBoundary(root, approximateInput, op, at));
    }
    for (const [factor, count] of counts) {
      if (count !== countRealPolynomialRoots(factor, op, at)) throw new FormulaError(uncertainBoundaries, at);
    }

    const compare = (a, b) => compareRealPolynomialRoots(a, b, op, at);
    boundaries.sort((a, b) => compare(a.point, b.point));
    for (let i = 1; i < boundaries.length; i++) {
      if (compare(boundaries[i - 1].upper, boundaries[i].lower) >= 0) {
        throw new FormulaError(uncertainBoundaries, at);
      }
    }

    const { positive, inclusive } = inequalityComparisons[comparison];
    let matches = (componentSign(coefficients[0], at) > 0) === positive;
    const gaps = Array(boundaries.length + 1);
    gaps[boundaries.length] = matches;
    for (let i = boundaries.length - 1; i >= 0; i--) {
      if (boundaries[i].multiplicity % 2) matches = !matches;
      gaps[i] = matches;
    }

    const intervals = [];
    gaps.forEach((included, i) => {
      const upper = i < boundaries.length ? i : null;
      if (included) {
        const lower = i > 0 ? i - 1 : null;
        const previous = intervals.at(-1);
        if (inclusive && lower !== null && previous?.upper === lower) previous.upper = upper;
        else intervals.push({ lower, upper, closed: inclusive });
      } else if (inclusive && upper !== null && !gaps[i + 1]) {
        intervals.push({ lower: upper, upper, closed: true });
      }
    });
    return { comparison, boundaries, intervals };
  }

  const comparisonOperators = {
    "=": { tex: "=", label: "Gleich", signs: [0] },
    "≠": { tex: "\\ne", label: "Ungleich", signs: [-1, 1] },
    "<": { ...inequalityComparisons["<"], signs: [-1] },
    "≤": { ...inequalityComparisons["≤"], signs: [-1, 0] },
    ">": { ...inequalityComparisons[">"], signs: [1] },
    "≥": { ...inequalityComparisons["≥"], signs: [0, 1] },
  };
  const maxIdentityDegree = 32;
  const maxIdentityDigits = 512;
  const comparisonBoundFields = { sum: [2], product: [2], integral: [2], derivative: [1], solve: [0, 1] };
  const comparisonConstantBounds = {
    pi: ["3.1415926535897932", "3.1415926535897933"].map(decimalFraction),
    euler: ["2.7182818284590452", "2.7182818284590453"].map(decimalFraction),
  };
  const comparisonRadicalBounds = [
    [fraction(1n), fraction(1n)],
    ["1.4142135623730950", "1.4142135623730951"].map(decimalFraction),
    ["1.7320508075688772", "1.7320508075688773"].map(decimalFraction),
    ["2.4494897427831780", "2.4494897427831781"].map(decimalFraction),
  ];

  function containsFreeVariable(item, boundX = false) {
    if (!isNode(item)) return false;
    if (item.kind === "call" && item.command.startsWith("var:")) return item.command !== "var:x" || !boundX;
    const bound = Object.hasOwn(comparisonBoundFields, item.command) ? comparisonBoundFields[item.command] : [];
    return item.fields?.some((row, i) => row.items.some(child => containsFreeVariable(child, boundX || bound.includes(i)))) ?? false;
  }

  function hasFreeComparisonVariable(code, cache) {
    if (cache.has(code)) return cache.get(code);
    let free = false;
    if (code.kind === "binary") free = hasFreeComparisonVariable(code.left, cache) || hasFreeComparisonVariable(code.right, cache);
    else if (code.kind === "unary") free = hasFreeComparisonVariable(code.operand, cache);
    else if (code.kind === "node") free = containsFreeVariable(code.node);
    cache.set(code, free);
    return free;
  }

  function boundedPolynomial(coefficients) {
    while (coefficients.length > 1 && isZero(coefficients.at(-1))) coefficients.pop();
    if (coefficients.length - 1 > maxIdentityDegree ||
        coefficients.some(({ numerator, denominator }) =>
          absolute(numerator).toString().length > maxIdentityDigits || denominator.toString().length > maxIdentityDigits)) {
      return null;
    }
    return coefficients;
  }

  function polynomialOperation(operator, a, b, at, context) {
    if (operator === "/" && b?.length === 1 && isZero(b[0])) throw new FormulaError("Division durch 0", at);
    if (!a || !b) return null;
    const zero = fraction(0n);
    const op = (symbol, x, y) => applyOperator(symbol, x, y, at, context);
    if (operator === "/") {
      return b.length === 1 ? boundedPolynomial(a.map(coefficient => op("/", coefficient, b[0]))) : null;
    }
    if (operator === "*") {
      if (a.length + b.length - 2 > maxIdentityDegree) return null;
      const product = Array(a.length + b.length - 1).fill(zero);
      a.forEach((x, i) => b.forEach((y, j) => { product[i + j] = op("+", product[i + j], op("*", x, y)); }));
      return boundedPolynomial(product);
    }
    return boundedPolynomial(Array.from({ length: Math.max(a.length, b.length) },
      (_, i) => op(operator, a[i] ?? zero, b[i] ?? zero)));
  }

  function identityPower(base, exponent, at, context) {
    if (!base || exponent?.length !== 1 || exponent[0].denominator !== 1n) return null;
    const power = exponent[0].numerator;
    if (base.length === 1 && isZero(base[0]) && power <= 0n) {
      throw new FormulaError(power === 0n ? "0 hoch 0 ist undefiniert" : "Division durch 0", at);
    }
    if (power < 0n || power > BigInt(maxIdentityDegree)) return null;

    let result = [fraction(1n)];
    for (let remaining = power; remaining > 0n; remaining >>= 1n) {
      if (remaining & 1n) result = polynomialOperation("*", result, base, at, context);
      if (remaining > 1n) base = polynomialOperation("*", base, base, at, context);
      if (!base || !result) return null;
    }
    return result;
  }

  function comparisonScalar(code, context) {
    return requireRealComponent(scalarValue(evaluate(code, context), code.at, context), code.at);
  }

  function readIdentityPolynomial(code, context, cache) {
    if (!hasFreeComparisonVariable(code, cache)) {
      const value = comparisonScalar(code, context);
      return isExact(value) ? boundedPolynomial([value]) : null;
    }
    if (--context.work.remaining < 0) throw new FormulaError(computationLimit, code.at);
    const read = expression => readIdentityPolynomial(expression, context, cache);
    if (code.kind === "binary") {
      const a = read(code.left), b = read(code.right);
      return polynomialOperation(code.operator, a, b, code.right.at, context);
    }
    if (code.kind === "unary") {
      const term = read(code.operand);
      return code.operator === "-" && term ? term.map(value => negate(value, code.at)) : term;
    }

    const { node, at } = code;
    const key = node.kind === "call" ? "fn:" + node.command : node.kind;
    if (!canUseKey(key, context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
    if (node.kind === "call" && node.command.startsWith("var:")) {
      return node.command === "var:x" ? [fraction(0n), fraction(1n)] : null;
    }
    if (node.kind === "group" && !node.closed) {
      const row = node.fields[0];
      throw new FormulaError("Schließende Klammer fehlt", position(row, row.items.length));
    }
    const parts = node.fields.map(row => read(parseFormulaRow(row, context)));
    if (node.kind === "group") return parts[0];
    if (node.kind === "fraction") return polynomialOperation("/", ...parts, position(node.fields[1]), context);
    if (node.kind === "power") return identityPower(...parts, position(node.fields[1]), context);
    return null;
  }

  function combineComparisonBounds(operator, a, b, at, context) {
    if (!a || !b) return null;
    const op = (symbol, x, y) => applyOperator(symbol, x, y, at, context);
    if (operator === "+") return [op("+", a[0], b[0]), op("+", a[1], b[1])];
    if (operator === "-") return [op("-", a[0], b[1]), op("-", a[1], b[0])];
    if (operator === "/" && b[0].numerator <= 0n && b[1].numerator >= 0n) return null;
    const endpoints = a.flatMap(x => b.map(y => op(operator, x, y))).sort(compareFractions);
    return [endpoints[0], endpoints.at(-1)];
  }

  function scalarComparisonBounds(value, at, context) {
    if (isExact(value)) return [value, value];
    if (value.euler) return comparisonConstantBounds.euler;
    if (value.pi) return combineComparisonBounds("*", [value.pi, value.pi], comparisonConstantBounds.pi, at, context);
    if (!value.radicals) return null;

    return value.radicals.reduce((bounds, coefficient, i) => {
      const term = combineComparisonBounds("*", [coefficient, coefficient], comparisonRadicalBounds[i], at, context);
      return combineComparisonBounds("+", bounds, term, at, context);
    }, [fraction(0n), fraction(0n)]);
  }

  function expressionComparisonBounds(code, context) {
    const read = expression => expressionComparisonBounds(expression, context);
    if (code.kind === "binary") return combineComparisonBounds(code.operator, read(code.left), read(code.right), code.at, context);
    if (code.kind === "unary") {
      const bounds = read(code.operand);
      return bounds && code.operator === "-" ? [negate(bounds[1], code.at), negate(bounds[0], code.at)] : bounds;
    }
    if (code.kind === "number") {
      const value = decimalFraction(code.text);
      return [value, value];
    }
    const node = code.node;
    if (node.kind === "call" && Object.hasOwn(comparisonConstantBounds, node.command)) {
      return comparisonConstantBounds[node.command];
    }
    if (node.kind === "group" || node.kind === "fraction") {
      const a = read(parseFormulaRow(node.fields[0], context));
      if (node.kind === "group") return a;
      const b = read(parseFormulaRow(node.fields[1], context));
      return combineComparisonBounds("/", a, b, code.at, context);
    }
    return null;
  }

  function compareFormulaTerms(a, b, operator, context) {
    const { signs } = comparisonOperators[operator];
    const at = b.code.at;
    if (a.free || b.free) {
      const left = a.free ? a.polynomial : isExact(a.value) ? boundedPolynomial([a.value]) : null;
      const right = b.free ? b.polynomial : isExact(b.value) ? boundedPolynomial([b.value]) : null;
      if (operator !== "=" || !left || !right) return { status: null, identity: false };
      const equal = left.length === right.length && left.every((value, i) => compareFractions(value, right[i]) === 0);
      return { status: equal, identity: true };
    }

    if (isExactComponent(a.value) && isExactComponent(b.value)) {
      const difference = applyOperator("-", a.value, b.value, at, context);
      return { status: signs.includes(componentSign(difference, at)), identity: false };
    }
    if (a.value.pi && b.value.pi) {
      return { status: signs.includes(compareFractions(a.value.pi, b.value.pi)), identity: false };
    }
    if (a.value.euler && b.value.euler) return { status: signs.includes(0), identity: false };

    const bounds = ({ value, code }) => scalarComparisonBounds(value, code.at, context) ??
      expressionComparisonBounds(code, context);
    const left = bounds(a), right = bounds(b);
    if (!left || !right) return { status: null, identity: false };
    const min = compareFractions(left[0], right[1]);
    const max = compareFractions(left[1], right[0]);
    const possible = [-1, 0, 1].filter(sign => sign >= min && sign <= max);
    const status = possible.every(sign => signs.includes(sign)) ? true :
      possible.some(sign => signs.includes(sign)) ? null : false;
    return { status, identity: false };
  }

  function evaluateComparison(node, context, at) {
    if (!canUseKey("check", context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
    const { fields, operators } = node;
    if (node.parent.owner || node.parent.items.length !== 1 ||
        fields.length !== operators.length + 1 || operators.some(op => !Object.hasOwn(comparisonOperators, op))) {
      throw new FormulaError("Ungültige Vergleichskette", at);
    }
    const cache = new WeakMap();
    const operands = fields.map(row => {
      const code = parseFormulaRow(row, context);
      const free = hasFreeComparisonVariable(code, cache);
      return free ? { code, free, polynomial: readIdentityPolynomial(code, context, cache) }
        : { code, free, value: comparisonScalar(code, context) };
    });
    if (!operators.length) throw new FormulaError("Füge ein Vergleichszeichen hinzu", position(fields[0], fields[0].items.length));
    const checks = operators.map((operator, i) => ({
      operator, ...compareFormulaTerms(operands[i], operands[i + 1], operator, context),
    }));
    const status = checks.some(check => check.status === false) ? false :
      checks.some(check => check.status === null) ? null : true;
    return { check: { status, checks } };
  }

  const statisticColumns = ["x", "y", "freq"];
  const statisticRowLimits = [160, 80, 53];
  const regressionModels = {
    linear: { name: "Linear", tex: "y=a+bx" },
    quadratic: { name: "Quadratisch", tex: "y=a+bx+cx^2" },
    logarithmic: { name: "Logarithmisch", tex: "y=a+b\\ln x", transformX: "log" },
    exponential: { name: "Exponentiell mit e", tex: "y=a\\mathrm{e}^{bx}", transformY: "log" },
    exponentialBase: { name: "Exponentiell mit Basis", tex: "y=ab^x", transformY: "log" },
    power: { name: "Potenzmodell", tex: "y=ax^b", transformX: "log", transformY: "log" },
    inverse: { name: "Invers", tex: "y=a+\\frac{b}{x}", transformX: "inverse" },
  };

  function statisticCell() {
    return { row: newRow(null), value: undefined, issue: null };
  }

  function statisticRow() {
    return statisticColumns.map(() => statisticCell());
  }

  function statisticDraft(paired) {
    return {
      paired, frequencies: false, rows: [statisticRow()], selectedRow: 0, selectedColumn: 0,
      view: "data", model: "linear", direction: "x", forecasts: { x: statisticCell(), y: statisticCell() },
    };
  }

  function visibleStatisticColumns(draft) {
    return draft.frequencies ? (draft.paired ? [0, 1, 2] : [0, 2]) : (draft.paired ? [0, 1] : [0]);
  }

  function requireStatistics(context, at) {
    if (!canUseKey("statistics", context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
  }

  function readStatisticCell(cell, column, context) {
    const at = position(cell.row);
    requireStatistics(context, at);
    if (cell.value !== undefined) return cell.value;
    try {
      if (column === "freq" && !cell.row.items.length) return fraction(1n);
      if (!cell.row.items.length) throw new FormulaError("Ergänze den Wert für " + column, at);
      const value = requireRealComponent(scalarValue(evaluateRow(cell.row, context), at, context), at);
      if (column === "freq" && (!isExact(value) || value.denominator !== 1n || value.numerator < 0n)) {
        throw new FormulaError("Die Häufigkeit muss eine nichtnegative ganze Zahl sein", at);
      }
      cell.issue = null;
      cell.value = value;
      return value;
    } catch (issue) {
      if (issue instanceof FormulaError) cell.issue = issue;
      throw issue;
    }
  }

  function readStatisticData(draft, context, at) {
    requireStatistics(context, at);
    const columns = visibleStatisticColumns(draft);
    if (draft.rows.length > statisticRowLimits[columns.length - 1]) throw new FormulaError("Zeilengrenze erreicht", at);
    const data = [];
    for (const cells of draft.rows) {
      if (columns.every(i => cells[i].row.items.length === 0)) continue;
      const weight = draft.frequencies ? readStatisticCell(cells[2], "freq", context) : fraction(1n);
      const sample = { weight };
      for (const i of draft.paired ? [0, 1] : [0]) {
        const name = statisticColumns[i], location = position(cells[i].row);
        const value = readStatisticCell(cells[i], name, context);
        const exact = isExactComponent(value);
        sample[name] = { value: exact ? value : numericFraction(value, location), exact, at: location };
      }
      if (!isZero(weight)) data.push(sample);
    }
    if (!data.length) throw new FormulaError("Es fehlt eine Beobachtung mit positiver Häufigkeit", at);
    return data;
  }

  function statisticSum(data, value, op) {
    return data.reduce((sum, row) => op("+", sum, op("*", row.weight, value(row))), fraction(0n));
  }

  function statisticSquareRoot(value, at) {
    if (!isExact(value)) return rootValue(value, 2n, at, true);
    const exact = exactRationalRoot(value, 2n, true);
    if (exact !== null) return exact;
    // Keep numbers such as 10^-400 representable while taking the square root.
    const [mantissa, exponent = "0"] = formatDecimal(value).split("e");
    const scale = Math.floor(Number(exponent) / 2);
    const number = Math.sqrt(Number(mantissa) * 10 ** (Number(exponent) - 2 * scale)) * 10 ** scale;
    if (number === 0 && !isZero(value)) throw new FormulaError("Standardabweichung außerhalb des Rechenbereichs", at);
    return approximate(number, at);
  }

  function statisticMedian(sorted, start, count, op) {
    const itemAt = rank => {
      for (const { value, weight } of sorted) {
        if (rank < weight.numerator) return value;
        rank -= weight.numerator;
      }
    };
    const middle = count / 2n;
    const high = itemAt(start + middle);
    return count % 2n ? high : op("/", op("+", itemAt(start + middle - 1n), high), fraction(2n));
  }

  function summarizeStatistics(data, paired, at, context) {
    requireStatistics(context, at);
    const op = (symbol, a, b) => applyOperator(symbol, a, b, at, context);
    const sum = value => statisticSum(data, value, op);
    const count = sum(() => fraction(1n));
    const metrics = [["n", count]];
    for (const axis of paired ? ["x", "y"] : ["x"]) {
      const exact = data.every(row => row[axis].exact);
      const total = sum(row => row[axis].value);
      const squares = sum(({ [axis]: { value } }) => op("*", value, value));
      const mean = op("/", total, count);
      const centered = sum(row => {
        const difference = op("-", row[axis].value, mean);
        return op("*", difference, difference);
      });
      const population = op("/", centered, count);
      const sample = count.numerator > 1n ? op("/", centered, fraction(count.numerator - 1n)) : null;
      const sorted = data.map(row => ({ value: row[axis].value, weight: row.weight })).sort((a, b) =>
        componentSign(op("-", a.value, b.value), at));
      const values = [
        ["\\sum " + axis, total], ["\\sum " + axis + "^2", squares], ["\\bar " + axis, mean],
        ["\\sigma_" + axis + "^2", population], ["\\sigma_" + axis, statisticSquareRoot(population, at)],
        ["s_" + axis + "^2", sample], ["s_" + axis, sample && statisticSquareRoot(sample, at)],
        ["\\min(" + axis + ")", sorted[0].value],
      ];
      if (!paired) {
        const n = count.numerator, half = n / 2n;
        values.push(["Q_1", half ? statisticMedian(sorted, 0n, half, op) : sorted[0].value],
          ["\\mathrm{Med}", statisticMedian(sorted, 0n, n, op)],
          ["Q_3", half ? statisticMedian(sorted, n - half, half, op) : sorted[0].value]);
      }
      values.push(["\\max(" + axis + ")", sorted.at(-1).value]);
      metrics.push(...values.map(([label, value]) => [label, value, !exact]));
    }
    if (paired) {
      const exactX = data.every(({ x }) => x.exact);
      const exactXY = exactX && data.every(({ y }) => y.exact);
      const square = value => op("*", value, value);
      metrics.push(
        ["\\sum xy", sum(({ x, y }) => op("*", x.value, y.value)), !exactXY],
        ["\\sum x^3", sum(({ x }) => op("*", square(x.value), x.value)), !exactX],
        ["\\sum x^2y", sum(({ x, y }) => op("*", square(x.value), y.value)), !exactXY],
        ["\\sum x^4", sum(({ x }) => square(square(x.value))), !exactX],
      );
    }
    return metrics;
  }

  function statisticTransform(value, transform, at, context, name) {
    if (transform === "inverse") {
      if (isZero(value)) throw new FormulaError(name + " muss für die inverse Regression von 0 verschieden sein", at);
      return applyOperator("/", fraction(1n), value, at, context);
    }
    if (transform === "log") {
      if (componentSign(value, at) <= 0) throw new FormulaError(name + " muss für dieses Modell größer als 0 sein", at);
      if (isExact(value) && compareFractions(value, fraction(1n, 2n)) >= 0 &&
          compareFractions(value, fraction(3n, 2n)) <= 0) {
        const offset = applyOperator("-", value, fraction(1n), at, context);
        return decimalFraction(String(Math.log1p(Number(formatDecimal(offset)))));
      }
      const [mantissa, exponent = "0"] = (isExact(value) ? formatDecimal(value) : String(asNumber(value, at))).split("e");
      return decimalFraction(String(Math.log(Number(mantissa)) + Number(exponent) * Math.LN10));
    }
    return value;
  }

  function statisticExp(value, at) {
    const number = Math.exp(isExact(value) ? Number(formatDecimal(value)) : asNumber(value, at));
    if (number === 0 || !Number.isFinite(number)) throw new FormulaError("Exponentialwert außerhalb des Rechenbereichs", at);
    return approximate(number, at);
  }

  function fitStatisticRegression(data, name, at, context) {
    requireStatistics(context, at);
    if (!Object.hasOwn(regressionModels, name)) throw new FormulaError("Unbekanntes Regressionsmodell", at);
    if (!data?.length || data.some(row => !row.y)) throw new FormulaError("Die Regression braucht vollständige Wertepaare", at);
    const model = regressionModels[name];
    const op = (symbol, a, b) => applyOperator(symbol, a, b, at, context);
    const isApproximate = Boolean(model.transformX === "log" || model.transformY || data.some(({ x, y }) => !x.exact || !y.exact));
    const points = data.map(({ x, y, weight }) => ({
      u: statisticTransform(x.value, model.transformX, x.at, context, "x"),
      v: statisticTransform(y.value, model.transformY, y.at, context, "y"),
      weight,
    }));
    const sum = value => statisticSum(points, value, op);
    const one = fraction(1n);
    const n = sum(() => one);
    const meanU = op("/", sum(({ u }) => u), n);
    const meanV = op("/", sum(({ v }) => v), n);
    const square = value => op("*", value, value);
    const centered = points.map(({ u, v, weight }) => ({ u: op("-", u, meanU), v: op("-", v, meanV), weight }));
    const centeredSum = value => statisticSum(centered, value, op);
    const xx = centeredSum(({ u }) => square(u));
    if (isZero(xx)) throw new FormulaError("Die Regression braucht verschiedene x-Werte", at);
    const xy = centeredSum(({ u, v }) => op("*", u, v));
    const slope = op("/", xy, xx);
    if (name === "quadratic") {
      const xxx = centeredSum(({ u }) => op("*", square(u), u));
      const xxxx = centeredSum(({ u }) => square(square(u)));
      const xxy = centeredSum(({ u, v }) => op("*", square(u), v));
      const adjusted = op("-", xxxx, op("/", square(xx), n));
      const determinant = op("-", op("*", xx, adjusted), square(xxx));
      if (isZero(determinant)) throw new FormulaError("Quadratische Regression braucht drei verschiedene x-Werte", at);
      const c = op("/", op("-", op("*", xx, xxy), op("*", xxx, xy)), determinant);
      const bCenter = op("/", op("-", xy, op("*", xxx, c)), xx);
      const aCenter = op("-", meanV, op("/", op("*", c, xx), n));
      const b = op("-", bCenter, op("*", fraction(2n), op("*", c, meanU)));
      const a = op("-", aCenter, op("*", meanU, op("-", bCenter, op("*", c, meanU))));
      return { name, a, b, c, isApproximate };
    }

    const yy = centeredSum(({ v }) => square(v));
    const intercept = op("-", meanV, op("*", slope, meanU));
    let correlation = null;
    if (!isZero(yy)) {
      const squared = op("/", square(xy), op("*", xx, yy));
      const magnitude = statisticSquareRoot(squared, at);
      correlation = componentSign(xy, at) < 0 ? negate(magnitude, at) : magnitude;
    }
    return {
      name, intercept, slope, correlation, isApproximate,
      a: model.transformY ? statisticExp(intercept, at) : intercept,
      b: name === "exponentialBase" ? statisticExp(slope, at) : slope,
    };
  }

  function statisticForecast(fit, input, direction, at, context) {
    requireStatistics(context, at);
    const { name, a, b, c, intercept, slope, isApproximate } = fit;
    const model = regressionModels[name];
    const approximateInput = !isExactComponent(input);
    const value = approximateInput ? numericFraction(input, at) : input;
    const approximateResult = isApproximate || approximateInput;
    const op = (symbol, x, y) => applyOperator(symbol, x, y, at, context);
    if (direction === "x") {
      let y;
      if (name === "quadratic") y = op("+", a, op("*", value, op("+", b, op("*", c, value))));
      else {
        const u = statisticTransform(value, model.transformX, at, context, "x");
        const estimate = op("+", intercept, op("*", slope, u));
        y = model.transformY ? statisticExp(estimate, at) : estimate;
      }
      return { values: [y], approximateResult };
    }

    if (name === "quadratic" && !isZero(c)) {
      const coefficients = [c, b, op("-", a, value)];
      const { roots } = solvePolynomial(coefficients, at, context, approximateResult);
      const real = roots.map(({ value }) => value).filter(root =>
        !root.formula?.imaginary && (!root.complex || isZero(root.complex.imaginary)));
      if (!real.length) throw new FormulaError("Für dieses y gibt es keinen reellen Schätzwert für x", at);
      real.sort((left, right) => (left.formula || isExactComponent(left)) && (right.formula || isExactComponent(right))
        ? compareRealPolynomialRoots(left, right, op, at)
        : rootPartsAsNumbers(left, at)[0] - rootPartsAsNumbers(right, at)[0]);
      return { values: real, approximateResult };
    }
    const offset = op("-", statisticTransform(value, model.transformY, at, context, "y"), intercept ?? a);
    const gradient = slope ?? b;
    if (isZero(gradient)) {
      throw new FormulaError(isZero(offset) ? "Die konstante Regression hat hier keinen eindeutigen x-Wert" :
        "Für dieses y liefert die konstante Regression keinen x-Wert", at);
    }
    const u = op("/", offset, gradient);
    if (model.transformX === "inverse" && isZero(u)) {
      throw new FormulaError("Für dieses y gibt es keinen endlichen Schätzwert für x", at);
    }
    const x = model.transformX === "log" ? statisticExp(u, at) : statisticTransform(u, model.transformX, at, context, "x");
    return { values: [x], approximateResult };
  }

  const distributionVariants = {
    normalDensity: { label: "Normaldichte", parameters: ["x", "mean", "sigma"], tex: "f(x)" },
    normalCumulative: { label: "Kumulative Normalverteilung", short: "Normal kumulativ", parameters: ["lower", "upper", "mean", "sigma"], tex: "P(a\\le X\\le b)" },
    inverseNormal: { label: "Inverse Normalverteilung", short: "Normal invers", parameters: ["area", "mean", "sigma"], tex: "x_{\\alpha}" },
    binomialMass: { label: "Binomial-Einzelwahrscheinlichkeit", short: "Binomial einzeln", parameters: ["n", "p"], discrete: "binomial", tex: "P(X=k)" },
    binomialCumulative: { label: "Kumulative Binomialverteilung", short: "Binomial kumulativ", parameters: ["n", "p"], discrete: "binomial", cumulative: true, tex: "P(X\\le k)" },
    poissonMass: { label: "Poisson-Einzelwahrscheinlichkeit", short: "Poisson einzeln", parameters: ["lambda"], discrete: "poisson", tex: "P(X=k)" },
    poissonCumulative: { label: "Kumulative Poissonverteilung", short: "Poisson kumulativ", parameters: ["lambda"], discrete: "poisson", cumulative: true, tex: "P(X\\le k)" },
  };
  const distributionParameters = {
    x: ["x", "Wert x"], mean: ["\\mu", "Mittelwert μ"], sigma: ["\\sigma", "Standardabweichung σ"],
    lower: ["a", "Untere Grenze a"], upper: ["b", "Obere Grenze b"], area: ["\\alpha", "Linke Fläche α"],
    k: ["k", "Zählwert k"], n: ["n", "Anzahl Versuche n"], p: ["p", "Erfolgswahrscheinlichkeit p"], lambda: ["\\lambda", "Mittelwert λ"],
  };
  const distributionListLimit = 45;
  const distributionCountLimit = 1000000n;
  const exactBinomialLimit = 512n;
  const exactBinomialDigits = 4096n;
  const distributionEpsilon = 4e-15;
  const logSqrtTwoPi = 0.5 * Math.log(2 * Math.PI);

  function distributionField(node, index) {
    const { parameters, discrete } = distributionVariants[node.variant];
    if (!discrete) return parameters[index];
    if (node.list) return parameters[index] ?? "k";
    return index === 0 ? "k" : parameters[index - 1];
  }

  function distributionTex(node, parts) {
    const { parameters } = distributionVariants[node.variant];
    const lines = parts.map((part, i) => {
      const field = distributionField(node, i);
      const symbol = field === "k" && node.list ? "k_{" + (i - parameters.length + 1) + "}" : distributionParameters[field][0];
      return symbol + "&=" + part;
    });
    return "\\begin{aligned}" + lines.join("\\\\") + "\\end{aligned}";
  }

  function distributionLog(value, at) {
    if (!isExact(value)) return Math.log(asNumber(value, at));
    const [mantissa, exponent = "0"] = formatDecimal(value).split("e");
    return Math.log(Number(mantissa)) + Number(exponent) * Math.LN10;
  }

  function distributionProbability(value, at) {
    const p = isExact(value) ? value : numericFraction(value, at);
    if (p.numerator < 0n || p.numerator > p.denominator) {
      throw new FormulaError("Die Wahrscheinlichkeit muss zwischen 0 und 1 liegen", at);
    }
    const q = fraction(p.denominator - p.numerator, p.denominator);
    const numbers = [Number(formatDecimal(p)), Number(formatDecimal(q))];
    const lower = compareFractions(p, q) <= 0;
    const logP = lower ? distributionLog(p, at) : Math.log1p(-numbers[1]);
    const logQ = lower ? Math.log1p(-numbers[0]) : distributionLog(q, at);
    return { p, q, logP, logQ, numbers, exact: isExact(value) };
  }

  // P(1/2, z^2/2) is the central probability for |Z| <= z.
  function normalCentral(z, at) {
    if (z === 0) return 0;
    const t = z * z / 2;
    if (t >= 1.5) return -Math.expm1(Math.LN2 + normalLogTail(z, at));
    if (t === 0) return Math.sqrt(2 / Math.PI) * z;
    let term = 1, sum = 1;
    for (let i = 1; i <= 160; i++) {
      term *= t / (i + 0.5);
      sum += term;
      if (term <= distributionEpsilon * sum) return Math.sqrt(2 / Math.PI) * z * Math.exp(-t) * sum;
    }
    throw new FormulaError("Die Normalverteilung konvergiert nicht", at);
  }

  // Upper regularized gamma at a=1/2, using its continued fraction (DLMF §8.9).
  function normalLogTail(z, at) {
    if (!Number.isFinite(z)) return -Infinity;
    const t = z * z / 2;
    if (!Number.isFinite(t)) return -Infinity;
    if (t < 1.5) return Math.log1p(-normalCentral(z, at)) - Math.LN2;
    const small = 1e-300;
    let b = t + 0.5, c = 1 / small, d = 1 / b, factor = d;
    for (let i = 1; i <= 200; i++) {
      const a = i * (0.5 - i);
      b += 2;
      d = 1 / (b + a * d);
      c = b + a / c;
      const correction = d * c;
      factor *= correction;
      if (Math.abs(correction - 1) <= distributionEpsilon) {
        return 0.5 * Math.log(t) - t - 0.5 * Math.log(Math.PI) + Math.log(factor) - Math.LN2;
      }
    }
    throw new FormulaError("Der Rand der Normalverteilung konvergiert nicht", at);
  }

  function normalInterval(a, b, width, at) {
    if (Number.isFinite(a) && width > 0 && width * (1 + Math.abs(a)) < 0.01) {
      // Three-point Gauss–Legendre integration avoids cancellation for narrow intervals.
      const middle = a + width / 2;
      const offset = width * Math.sqrt(0.6) / 2;
      const weight = 4 / 9 + (5 / 9) * Math.cosh(middle * offset) * Math.exp(-offset * offset / 2);
      return Math.exp(Math.log(width) - middle * middle / 2 - logSqrtTwoPi) * weight;
    }
    if (a === b) return 0;
    if (a < 0 && b > 0) return (normalCentral(-a, at) + normalCentral(b, at)) / 2;
    const [near, far] = b <= 0 ? [-b, -a] : [a, b];
    const start = normalLogTail(near, at);
    return start === -Infinity ? 0 : Math.exp(start) * -Math.expm1(normalLogTail(far, at) - start);
  }

  function normalQuantile(area, mean, sigma, at, context) {
    if (isZero(area.p)) return { distributionInfinity: -1 };
    if (isZero(area.q)) return { distributionInfinity: 1 };
    const side = compareFractions(area.p, area.q);
    if (side === 0) return mean;
    const target = side < 0 ? area.logP : area.logQ;
    let low = 0, high = Math.max(1, Math.sqrt(-2 * target));
    for (let i = 0; i < 80; i++) {
      const middle = (low + high) / 2;
      if (middle === low || middle === high) break;
      if (normalLogTail(middle, at) > target) low = middle;
      else high = middle;
    }
    const signed = side * (low + high) / 2;
    const shift = applyOperator("*", sigma, decimalFraction(String(signed)), at, context);
    const value = applyOperator("+", mean, shift, at, context);
    const number = isExact(value) ? Number(formatDecimal(value)) : asNumber(value, at);
    return approximate(number, at);
  }

  function stirlingError(n) {
    if (n < 16) {
      let factorialLog = 0;
      for (let i = 2; i <= n; i++) factorialLog += Math.log(i);
      return factorialLog - (n + 0.5) * Math.log(n) + n - logSqrtTwoPi;
    }
    const inverseSquare = 1 / (n * n);
    return (1 / 12 - inverseSquare * (1 / 360 - inverseSquare * (1 / 1260 -
      inverseSquare * (1 / 1680 - inverseSquare * (1 / 1188 - inverseSquare * (691 / 360360)))))) / n;
  }

  // Loader's deviance term, expanded about the mean to avoid subtracting large near-equal values.
  function distributionDeviance(x, mean, logMean) {
    const distance = x - mean;
    const v = distance / (x + mean);
    if (Math.abs(v) > 0.125) return x * (Math.log(x) - logMean) - distance;
    let sum = distance * v, term = 2 * x * v;
    for (let i = 3; i <= 39; i += 2) {
      term *= v * v;
      const next = sum + term / i;
      if (next === sum) break;
      sum = next;
    }
    return sum;
  }

  function binomialLogMass(n, k, distribution) {
    const { logP, logQ, numbers } = distribution;
    if (k === 0) return n * logQ;
    if (k === n) return n * logP;
    const other = n - k, logN = Math.log(n);
    const left = distributionDeviance(k, n * numbers[0], logN + logP);
    const right = distributionDeviance(other, n * numbers[1], logN + logQ);
    const spreadLog = Math.log(Math.min(k, other)) + Math.log1p(-Math.min(k, other) / n);
    return stirlingError(n) - stirlingError(k) - stirlingError(other) - left - right - logSqrtTwoPi - spreadLog / 2;
  }

  function poissonLogMass(k, mean, logMean) {
    return k === 0 ? -mean : -stirlingError(k) - distributionDeviance(k, mean, logMean) - logSqrtTwoPi - Math.log(k) / 2;
  }

  function discreteLogTail(start, stop, step, logMass, ratio, at) {
    let relativeMass = 1, sum = 1;
    for (let index = start; index !== stop; index += step) {
      if (Math.abs(index - start) >= 50000) throw new FormulaError("Die Verteilung konvergiert im Rechenbereich nicht", at);
      const factor = ratio(index);
      relativeMass *= factor;
      // The recurrence ratios decrease along the chosen tail.
      if (factor < 1 && relativeMass <= distributionEpsilon * sum * (1 - factor)) break;
      sum += relativeMass;
    }
    return logMass(start) + Math.log(sum);
  }

  function exactBinomial(n, k, probability, cumulative) {
    const { numerator: a, denominator: b } = probability;
    const c = b - a;
    const total = b ** n;
    if (!cumulative) return fraction(combination(n, k) * a ** k * c ** (n - k), total);
    const complement = k + 1n > n - k;
    let term = complement ? a ** n : c ** n;
    let sum = term;
    for (let j = complement ? n : 0n; complement ? j > k + 1n : j < k;) {
      if (complement) {
        term = term * j * c / ((n - j + 1n) * a);
        j--;
      } else {
        term = term * (n - j) * a / ((j + 1n) * c);
        j++;
      }
      sum += term;
    }
    return fraction(complement ? total - sum : sum, total);
  }

  function binomialProbability(n, k, probability, cumulative, at) {
    const { p, q, logP, logQ, exact, numbers } = probability;
    if (k > n) return fraction(cumulative ? 1n : 0n);
    if (n === 0n || isZero(p)) return fraction(cumulative || k === 0n ? 1n : 0n);
    if (isZero(q) || k === n && cumulative) return fraction(k === n ? 1n : 0n);
    if (exact && n <= exactBinomialLimit && n * BigInt(p.denominator.toString().length) <= exactBinomialDigits) {
      return exactBinomial(n, k, p, cumulative);
    }
    const trials = Number(n), successes = Number(k);
    const logMass = index => binomialLogMass(trials, index, probability);
    if (!cumulative) return approximate(Math.exp(logMass(successes)), at);
    if (successes < trials * numbers[0]) {
      const logTail = discreteLogTail(successes, 0, -1, logMass,
        j => Math.exp(Math.log(j / (trials - j + 1)) + logQ - logP), at);
      return approximate(Math.exp(logTail), at);
    }
    const logTail = discreteLogTail(successes + 1, trials, 1, logMass,
      j => Math.exp(Math.log((trials - j) / (j + 1)) + logP - logQ), at);
    return approximate(-Math.expm1(logTail), at);
  }

  function poissonProbability(k, value, cumulative, at) {
    const successes = Number(k);
    if (isZero(value)) return fraction(cumulative || k === 0n ? 1n : 0n);
    const logMean = distributionLog(value, at);
    const mean = isExact(value) ? Number(formatDecimal(value)) : asNumber(value, at);
    const logMass = index => poissonLogMass(index, mean, logMean);
    if (!cumulative) return approximate(Math.exp(logMass(successes)), at);
    if (successes < mean) {
      const logTail = discreteLogTail(successes, 0, -1, logMass, j => j / mean, at);
      return approximate(Math.exp(logTail), at);
    }
    const logTail = discreteLogTail(successes + 1, Infinity, 1, logMass, j => mean / (j + 1), at);
    return approximate(-Math.expm1(logTail), at);
  }

  function evaluateDistribution(node, context, at) {
    if (!canUseKey("distribution", context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
    const variant = distributionVariants[node.variant];
    const extra = node.fields.length - (variant?.parameters.length ?? 0);
    if (!Object.hasOwn(distributionVariants, node.variant) || node.parent.owner || node.parent.items.length !== 1 ||
        (node.list ? !variant.discrete || extra < 1 || extra > distributionListLimit : extra !== Number(Boolean(variant.discrete)))) {
      throw new FormulaError("Ungültige Parameterfelder für die Verteilung", at);
    }

    const values = {}, places = {}, counts = [];
    node.fields.forEach((row, index) => {
      const key = distributionField(node, index), cursor = position(row);
      const literal = row.items.length === 1 && row.items[0]?.kind === "value" ? row.items[0].value : null;
      const value = literal?.distributionInfinity && (key === "lower" || key === "upper") ? literal :
        requireRealComponent(scalarValue(evaluateRow(row, context), cursor, context), cursor);
      const label = distributionParameters[key][1];
      if (key === "k") counts.push([boundedInteger(value, 0n, distributionCountLimit, cursor, label), cursor]);
      else {
        values[key] = value;
        places[key] = cursor;
      }
    });

    const { sigma, mean } = values;
    if (!variant.discrete && componentSign(sigma, places.sigma) <= 0) {
      throw new FormulaError("Die Standardabweichung σ muss größer als 0 sein", places.sigma);
    }
    const difference = (a, b, place) => applyOperator("-", a, b, place, context);
    const standardized = (value, place) => {
      if (value.distributionInfinity) return value.distributionInfinity * Infinity;
      const z = applyOperator("/", difference(value, mean, place), sigma, place, context);
      return isExact(z) ? Number(formatDecimal(z)) : asNumber(z, place);
    };
    const single = value => ({ distribution: { variant: node.variant, value } });
    if (node.variant === "normalDensity") {
      const z = standardized(values.x, places.x);
      return single(approximate(Math.exp(-z * z / 2 - logSqrtTwoPi - distributionLog(sigma, places.sigma)), places.x));
    }
    if (node.variant === "normalCumulative") {
      const { lower, upper } = values;
      const aInf = lower.distributionInfinity ?? 0, bInf = upper.distributionInfinity ?? 0;
      const order = aInf || bInf ? Math.sign(aInf - bInf) : componentSign(difference(lower, upper, places.upper), places.upper);
      if (order > 0) throw new FormulaError("Die obere Grenze muss mindestens so groß wie die untere sein", places.upper);
      if (order === 0 || aInf === -1 && bInf === 1) return single(fraction(order === 0 ? 0n : 1n));
      const widthValue = aInf || bInf ? null : applyOperator("/", difference(upper, lower, places.upper), sigma, places.sigma, context);
      const width = widthValue === null ? Infinity : isExact(widthValue) ? Number(formatDecimal(widthValue)) : asNumber(widthValue, places.upper);
      return single(approximate(normalInterval(standardized(lower, places.lower), standardized(upper, places.upper), width, places.upper), places.upper));
    }
    if (node.variant === "inverseNormal") {
      return single(normalQuantile(distributionProbability(values.area, places.area), mean, sigma, places.area, context));
    }

    let calculate;
    if (variant.discrete === "binomial") {
      const n = boundedInteger(values.n, 0n, distributionCountLimit, places.n, "Anzahl Versuche n");
      const p = distributionProbability(values.p, places.p);
      calculate = (k, place) => binomialProbability(n, k, p, variant.cumulative, place);
    } else {
      const { lambda } = values;
      const place = places.lambda;
      const max = fraction(distributionCountLimit);
      if (componentSign(lambda, place) < 0 || componentSign(difference(lambda, max, place), place) > 0) {
        throw new FormulaError("Der Poisson-Mittelwert λ muss zwischen 0 und " + distributionCountLimit + " liegen", place);
      }
      calculate = (k, location) => poissonProbability(k, lambda, variant.cumulative, location);
    }
    if (!node.list) return single(calculate(...counts[0]));
    const repeats = new Map();
    const rows = counts.map(([k, place]) => {
      if (!repeats.has(k)) repeats.set(k, calculate(k, place));
      return [k, repeats.get(k)];
    });
    return { distribution: { variant: node.variant, rows } };
  }

  const valueTableParameters = {
    f: ["f(x)", "Funktion f(x)"], g: ["g(x)", "Funktion g(x)"],
    start: ["\\text{Start}", "Startwert"], end: ["\\text{Ende}", "Endwert"], step: ["\\Delta x", "Schrittweite"],
  };

  function valueTableFields(paired) {
    return paired ? ["f", "g", "start", "end", "step"] : ["f", "start", "end", "step"];
  }

  function valueTableTex(node, parts) {
    const labels = valueTableFields(node.paired);
    const lines = parts.map((part, i) => valueTableParameters[labels[i]][0] + "&=" + part);
    return "\\begin{aligned}" + lines.join("\\\\") + "\\end{aligned}";
  }

  function parseTableFunction(row, context) {
    const code = parseFormulaRow(row, context);
    for (const item of row.items) {
      if (item?.kind === "group" && !item.closed) {
        const field = item.fields[0];
        throw new FormulaError("Schließende Klammer fehlt", position(field, field.items.length));
      }
      item?.fields?.forEach(field => parseTableFunction(field, context));
    }
    return code;
  }

  function evaluateValueTable(node, context, at) {
    if (!canUseKey("table", context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
    const fields = valueTableFields(node.paired);
    if (node.parent.owner || node.parent.items.length !== 1 || fields.length !== node.fields.length) {
      throw new FormulaError("Ungültige Eingabefelder für die Wertetabelle", at);
    }

    const functionCount = node.paired ? 2 : 1;
    const functions = node.fields.slice(0, functionCount);
    const parameters = node.fields.slice(functionCount);
    const places = parameters.map(row => position(row));
    const values = parameters.map((row, i) =>
      requireRealComponent(scalarValue(evaluateRow(row, context), places[i], context), places[i]));
    const piGrid = values.some(value => value.pi) &&
      values.every(value => value.pi || isExact(value) && isZero(value));
    const exact = values.map(value => isExactComponent(value) || piGrid);
    const [start, end, step] = values.map((value, i) =>
      piGrid ? value.pi ?? value : exact[i] ? value : numericFraction(value, places[i]));
    const stepAt = places[2], endAt = places[1];
    if (componentSign(step, stepAt) <= 0) throw new FormulaError("Die Schrittweite muss größer als 0 sein", stepAt);
    const sign = (a, b, place) => componentSign(applyOperator("-", a, b, place, context), place);
    if (sign(start, end, endAt) > 0) throw new FormulaError("Der Endwert muss mindestens so groß wie der Startwert sein", endAt);
    const xAt = i => applyOperator("+", start,
      applyOperator("*", fraction(BigInt(i)), step, stepAt, context), stepAt, context);
    const limit = node.paired ? 30 : 45;
    if (sign(xAt(limit), end, stepAt) <= 0) {
      throw new FormulaError("Höchstens " + limit + " Zeilen. Vergrößere die Schrittweite oder verkleinere den Bereich.", stepAt);
    }

    functions.forEach(row => parseTableFunction(row, context));
    const rows = [];
    for (let i = 0; i < limit; i++) {
      const current = xAt(i);
      if (sign(current, end, endAt) > 0) break;
      const x = piGrid ? piValue(current) : current;
      const rounded = !exact[0] || i > 0 && !exact[2];
      const valuesAtX = functions.map(row => {
        const place = position(row);
        try {
          const local = usingX(context, rounded ? approximate(asNumber(x, place), place) : x);
          return { value: requireRealComponent(scalarValue(evaluateRow(row, local), place, local), place) };
        } catch (issue) {
          if (!(issue instanceof FormulaError)) throw issue;
          return { error: issue.message };
        }
      });
      rows.push([{ value: x, rounded }, ...valuesAtX]);
    }
    return { valueTable: { paired: node.paired, rows } };
  }


  const spreadsheetWidth = 5;
  const spreadsheetHeight = 45;
  const spreadsheetColumns = "ABCDE";
  const spreadsheetSize = spreadsheetWidth * spreadsheetHeight;
  const sheetReferenceKey = /^[A-Z$:]$/;
  const sheetFunctionNames = { SUM: "sum", MEAN: "mean", MIN: "min", MAX: "max" };
  const sheetAddress = index => spreadsheetColumns[index % spreadsheetWidth] + (Math.floor(index / spreadsheetWidth) + 1);
  const sheetAddressTex = text => text ? "\\mathrm{" + text.replaceAll("$", "\\$") + "}" : "\\Box";

  function readSheetAddress(text) {
    const match = /^(\$?)([A-E])(\$?)([1-9]\d*)$/.exec(text);
    if (!match || Number(match[4]) > spreadsheetHeight) return null;
    const column = spreadsheetColumns.indexOf(match[2]);
    const row = Number(match[4]) - 1;
    return { row, column, index: row * spreadsheetWidth + column,
      fixedColumn: Boolean(match[1]), fixedRow: Boolean(match[3]) };
  }

  function sheetArea(first, last) {
    if (!first || !last) return null;
    const cells = [];
    for (let row = Math.min(first.row, last.row); row <= Math.max(first.row, last.row); row++) {
      for (let column = Math.min(first.column, last.column); column <= Math.max(first.column, last.column); column++) {
        cells.push(row * spreadsheetWidth + column);
      }
    }
    return cells;
  }

  function* sheetReferences(row) {
    for (const item of row.items) {
      if (item?.kind === "sheetReference" || item?.kind === "sheetRange") yield item;
      for (const field of item?.fields ?? []) yield* sheetReferences(field);
    }
  }

  function sheetDependencies(row) {
    const cells = new Set();
    for (const node of sheetReferences(row)) {
      const first = readSheetAddress(node.start);
      if (node.kind === "sheetRange") {
        for (const index of sheetArea(first, readSheetAddress(node.end)) ?? []) cells.add(index);
      } else if (first) cells.add(first.index);
    }
    return cells;
  }

  function copySheetFormula(row, source, destination) {
    const copy = structuredClone(row);
    const columns = destination % spreadsheetWidth - source % spreadsheetWidth;
    const rows = Math.floor(destination / spreadsheetWidth) - Math.floor(source / spreadsheetWidth);
    const shift = text => {
      const address = readSheetAddress(text);
      if (!address) return text;
      const column = address.column + (address.fixedColumn ? 0 : columns);
      const row = address.row + (address.fixedRow ? 0 : rows);
      return (address.fixedColumn ? "$" : "") + (spreadsheetColumns[column] ?? "?") +
        (address.fixedRow ? "$" : "") + (row >= 0 && row < spreadsheetHeight ? row + 1 : "?");
    };
    for (const reference of sheetReferences(copy)) {
      reference.start = shift(reference.start);
      if (reference.kind === "sheetRange") reference.end = shift(reference.end);
    }
    return copy;
  }

  function sheetReferenceValue(index, context, at) {
    const result = context.sheetResults.get(index);
    if (result?.issue) throw new FormulaError("Fehler in Bezugszelle " + sheetAddress(index), at);
    return result?.value;
  }

  function calculateSheetAggregate(operation, node, context) {
    const field = node.fields[0];
    if (!context.sheetResults) throw new FormulaError("Öffne die Tabellenkalkulation", position(field));
    const at = position(field);
    const [range] = field.items;
    if (field.items.length !== 1 || !["sheetRange", "sheetReference"].includes(range.kind)) {
      throw new FormulaError("Gib einen Zellbereich wie A1:A3 ein", at);
    }
    const first = readSheetAddress(range.start);
    const cells = sheetArea(first, range.kind === "sheetRange" ? readSheetAddress(range.end) : first);
    if (!cells) throw new FormulaError("Ungültiger Zellbereich. Verwende A1 bis E45", at);
    const values = cells.map(index => sheetReferenceValue(index, context, at)).filter(value => value !== undefined);
    if (!values.length && operation !== "sum") throw new FormulaError("Der Zellbereich enthält keine Werte", at);
    if (operation === "min" || operation === "max") {
      return values.reduce((best, value) => {
        const order = isExact(best) && isExact(value) ? compareFractions(value, best) :
          asNumber(value, at, context) - asNumber(best, at, context);
        return (operation === "min" ? order < 0 : order > 0) ? value : best;
      });
    }
    const sum = values.reduce((total, value) => applyOperator("+", total, value, at, context), fraction(0n));
    return operation === "sum" ? sum : applyOperator("/", sum, fraction(BigInt(values.length)), at, context);
  }

  class Spreadsheet {
    cells = new Map();
    results = new Map();
    stale = new Set();
    selected = 0;
    editing = false;
    automatic = true;
    showFormulas = false;
    clipboard = null;

    constructor(editor) {
      this.editor = editor;
    }

    setCells(changes) {
      if (!this.editor.canUse("spreadsheet")) return;
      for (const [index, row] of changes) {
        if (row?.items.length) this.cells.set(index, structuredClone(row));
        else {
          this.cells.delete(index);
          this.results.delete(index);
          this.stale.delete(index);
        }
      }
      if (this.clipboard?.cut && changes.has(this.clipboard.index)) this.clipboard = null;
      if (this.automatic) {
        this.recalculate();
        return;
      }
      const dependents = new Map();
      for (const [index, row] of this.cells) {
        for (const dependency of sheetDependencies(row)) {
          if (!dependents.has(dependency)) dependents.set(dependency, []);
          dependents.get(dependency).push(index);
        }
      }
      const affected = new Set(changes.keys());
      for (const index of affected) {
        if (this.cells.has(index)) this.stale.add(index);
        for (const dependent of dependents.get(index) ?? []) affected.add(dependent);
      }
    }

    evaluateCell(row, results) {
      const context = { ...evaluatorFor(this.editor), sheetResults: results };
      const at = position(row);
      try {
        return { value: requireRealComponent(evaluateRow(row, context), at) };
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        return { issue };
      }
    }

    calculate() {
      const results = new Map();
      if (!this.editor.canUse("spreadsheet")) return results;
      const visits = new Map();
      const stack = [];
      const visit = index => {
        const entry = { order: visits.size, low: visits.size, open: true };
        visits.set(index, entry);
        stack.push(index);
        const row = this.cells.get(index);
        const dependencies = sheetDependencies(row);
        for (const dependency of dependencies) {
          if (!this.cells.has(dependency)) continue;
          if (!visits.has(dependency)) {
            visit(dependency);
            entry.low = Math.min(entry.low, visits.get(dependency).low);
          } else if (visits.get(dependency).open) {
            entry.low = Math.min(entry.low, visits.get(dependency).order);
          }
        }
        // Completed strongly connected components appear in dependency order.
        if (entry.low !== entry.order) return;
        const component = [];
        do {
          const member = stack.pop();
          visits.get(member).open = false;
          component.push(member);
        } while (component.at(-1) !== index);

        if (component.length > 1 || dependencies.has(index)) {
          for (const member of component) {
            results.set(member, { issue: new FormulaError("Zirkelbezug", position(this.cells.get(member))) });
          }
        } else results.set(index, this.evaluateCell(row, results));
      };
      for (const index of this.cells.keys()) if (!visits.has(index)) visit(index);
      return results;
    }

    recalculate() {
      this.results = this.calculate();
      this.stale.clear();
    }

    copy(cut) {
      if (!this.editor.canUse("spreadsheet")) return;
      const row = this.cells.get(this.selected);
      this.clipboard = row ? { index: this.selected, row, cut } : null;
    }

    paste() {
      if (!this.editor.canUse("spreadsheet") || !this.clipboard) return;
      const { index, row, cut } = this.clipboard;
      if (cut && index === this.selected) {
        this.clipboard = null;
        return;
      }
      const changes = new Map([[this.selected, cut ? row : copySheetFormula(row, index, this.selected)]]);
      if (cut) changes.set(index, null);
      this.setCells(changes);
    }

    fill(text, values) {
      if (!this.editor.canUse("spreadsheet")) return;
      const addresses = /^([A-E][1-9]\d*)(?::([A-E][1-9]\d*))?$/i.exec(text.trim());
      const first = addresses && readSheetAddress(addresses[1].toUpperCase());
      const last = addresses && readSheetAddress((addresses[2] ?? addresses[1]).toUpperCase());
      const cells = sheetArea(first, last);
      if (!cells) return "Gib einen Bereich zwischen A1 und E45 ein";
      const source = this.cells.get(this.selected);
      if (!source) return "Wähle zuerst eine Zelle mit einem Wert oder einer Formel";
      const changes = new Map();
      const results = values ? this.calculate() : null;
      for (const index of cells) {
        const row = copySheetFormula(source, this.selected, index);
        if (values) {
          const result = this.evaluateCell(row, results);
          if (result.issue) return sheetAddress(index) + " · " + result.issue.message;
          row.items = [{ kind: "value", value: result.value }];
        }
        changes.set(index, row);
      }
      this.setCells(changes);
      return "";
    }
  }

  class Parser {
    constructor(row, calculationMode) {
      this.row = row;
      this.offset = 0;
      this.baseMode = calculationMode === "base";
      this.precedence = this.baseMode ? wordPrecedence : vectorExpressionMode(calculationMode) ? vectorPrecedence : precedence;
    }

    parse() {
      if (this.row.items.length === 0) throw new FormulaError("Fülle dieses Feld aus", position(this.row));
      const expression = this.expression(1);
      if (this.offset < this.row.items.length) {
        throw new FormulaError("Hier fehlt ein Rechenzeichen", position(this.row, this.offset));
      }
      return expression;
    }

    expression(minimum) {
      let left = this.prefix();
      while (this.offset < this.row.items.length) {
        const next = this.row.items[this.offset];
        const explicit = typeof next === "string" && Object.hasOwn(this.precedence, next);
        // Implicit multiplication in the scientific editor binds more tightly than division.
        const juxtaposed = !this.baseMode && (isNode(next) || isNumberPart(next));
        const level = explicit ? this.precedence[next] : juxtaposed ? 3 : 0;
        if (level < minimum) break;

        const operatorAt = explicit ? position(this.row, this.offset) : null;
        if (explicit) this.offset++;
        const right = this.expression(level + 1);
        left = { kind: "binary", operator: explicit ? next : "*", operatorAt, left, right, at: left.at };
      }
      return left;
    }

    prefix() {
      const at = position(this.row, this.offset);
      const next = this.row.items[this.offset];
      if (next === "-" || next === "+") {
        this.offset++;
        return { kind: "unary", operator: next, operand: this.prefix(), at };
      }
      if (isBaseDigit(next)) {
        const end = baseDigitEnd(this.row.items, this.offset);
        const digits = this.row.items.slice(this.offset, end).map(item => item.digit).join("");
        this.offset = end;
        return { kind: "baseNumber", at, digits, radix: next.radix };
      }
      if (isNumberPart(next)) {
        const start = this.offset;
        while (isNumberPart(this.row.items[this.offset])) this.offset++;
        const text = this.row.items.slice(start, this.offset).join("");
        if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
          const secondPoint = text.indexOf(".", text.indexOf(".") + 1);
          const invalidAt = secondPoint < 0 ? at : position(this.row, start + secondPoint);
          throw new FormulaError("Ungültige Dezimalzahl", invalidAt);
        }
        return { kind: "number", text, at };
      }
      if (isNode(next)) {
        this.offset++;
        return { kind: "node", node: next, at };
      }
      throw new FormulaError("Hier fehlt ein Wert", at);
    }
  }

  function parseFormulaRow(row, context) {
    let code = context.work.rows.get(row);
    if (!code) {
      code = new Parser(row, context.calculationMode).parse();
      context.work.rows.set(row, code);
    }
    return code;
  }

  function evaluateRow(row, context) {
    return evaluate(parseFormulaRow(row, context), context);
  }

  function evaluate({ kind, at, operator, operatorAt, operand, left, right, node, text, digits, radix }, context) {
    if (--context.work.remaining < 0) throw new FormulaError(computationLimit, at);
    const baseMode = context.profile === "wissenschaftlich" && context.calculationMode === "base";
    if (kind === "baseNumber") {
      if (!baseMode) throw new FormulaError("Basis-N-Zahlen sind in diesem Modus nicht freigegeben", at);
      return readWord(digits, radix, at);
    }
    if (kind === "number") {
      if (baseMode) throw new FormulaError("Hier ist eine Basis-N-Ganzzahl nötig", at);
      return decimalFraction(text);
    }
    if (kind === "binary") {
      const a = evaluate(left, context);
      const b = evaluate(right, context);
      if (operator === "*" && operatorAt && a.vector && b.vector && context.vectorProducts) {
        const { row, offset } = operatorAt;
        const offsets = context.vectorProducts.get(row) ?? new Set();
        offsets.add(offset);
        context.vectorProducts.set(row, offsets);
      }
      return baseMode ? wordOperation(operator, a, b, right.at) : applyOperator(operator, a, b, right.at, context, left.at);
    }
    if (kind === "unary") {
      if (baseMode && operator === "-" && operand.kind === "baseNumber" && operand.radix === 10) {
        return readWord(operand.digits, 10, operand.at, true);
      }
      const value = evaluate(operand, context);
      if (operator === "+") return value;
      return baseMode ? checkedWord(-requireWord(value, at), at) : negate(value, at);
    }
    if (node.kind === "value") {
      if (node.value.distributionInfinity) throw new FormulaError("Unendlichkeit ist nur als Intervallgrenze zulässig", at);
      if (isWord(node.value) !== baseMode) {
        throw new FormulaError("Dieser Wert ist in diesem Modus nicht freigegeben", at);
      }
      if (node.value.complex && (context.profile !== "wissenschaftlich" || context.calculationMode !== "complex")) {
        throw new FormulaError("Komplexe Zahlen sind in diesem Modus nicht freigegeben", at);
      }
      if (node.value.vector && !acceptsVectors(context.profile, context.calculationMode)) {
        throw new FormulaError("Vektoren sind in diesem Modus nicht freigegeben", at);
      }
      if (node.value.matrix && (context.profile !== "wissenschaftlich" || !supportsCalculationMode(context.calculationMode, "matrix"))) {
        throw new FormulaError("Matrizen sind in diesem Modus nicht freigegeben", at);
      }
      return node.value;
    }
    if (node.kind === "sheetReference" || node.kind === "sheetRange") {
      if (!canUseKey("spreadsheet", context.profile, context.calculationMode) || !context.sheetResults) {
        throw new FormulaError("Zellbezüge sind in diesem Modus nicht freigegeben", at);
      }
      if (node.kind === "sheetRange") throw new FormulaError("Verwende den Bereich in einer Bereichsfunktion", at);
      const address = readSheetAddress(node.start);
      if (!address) throw new FormulaError("Ungültiger Zellbezug. Verwende A1 bis E45", at);
      return sheetReferenceValue(address.index, context, at) ?? fraction(0n);
    }
    if (node.kind === "vectorLiteral") {
      if (!acceptsVectors(context.profile, context.calculationMode)) {
        throw new FormulaError("Vektoren sind in diesem Modus nicht freigegeben", at);
      }
      if (!node.closed) {
        const last = node.fields.at(-1);
        throw new FormulaError("Schließende Klammer ] fehlt", position(last, last.items.length));
      }
      const places = node.fields.map(row => position(row));
      const values = node.fields.map((row, index) => scalarValue(evaluateRow(row, context), places[index], context));
      return vectorFromComponents(values, places);
    }
    if (node.kind === "equation") return evaluateEquation(node, context, at);
    if (node.kind === "comparison") return evaluateComparison(node, context, at);
    if (node.kind === "distribution") return evaluateDistribution(node, context, at);
    if (node.kind === "valueTable") return evaluateValueTable(node, context, at);
    const key = node.kind === "call" ? "fn:" + node.command : node.kind;
    if (!canUseKey(key, context.profile, context.calculationMode)) {
      throw new FormulaError("Für dieses Aufgabenprofil oder diesen Modus nicht freigegeben", at);
    }
    if (node.kind === "call") return functions.get(node.command).calculate(node, context, at);

    const [first, second] = node.fields;
    const value = evaluateRow(first, context);
    if (node.kind === "group") {
      if (!node.closed) throw new FormulaError("Schließende Klammer fehlt", position(first, first.items.length));
      return value;
    }
    const a = scalarValue(value, position(first), context);
    const exactRadicals = ["real", "complex", "vector", "matrix", "algebra", "spreadsheet"].includes(context.calculationMode) || (gridModes.has(context.calculationMode) || context.calculationMode === "statistics");
    switch (node.kind) {
      case "fraction":
        return applyOperator("/", value, evaluateRow(second, context), position(second), context);
      case "power": {
        const exponentAt = position(second);
        const exponent = scalarValue(evaluateRow(second, context), exponentAt, context);
        if (a.vector) throw new FormulaError("Die Basis muss eine Zahl sein", position(first));
        if (exponent.vector || exponent.matrix) throw new FormulaError("Der Exponent muss eine Zahl sein", exponentAt);
        if (a.matrix) return matrixPower(a, exponent, position(first), exponentAt, context);
        return powerValue(a, exponent, position(first), exponentAt, context);
      }
      case "root":
        return rootValue(a, 2n, position(first), exactRadicals);
      case "indexedRoot":
        if (!isExact(a) || a.denominator !== 1n || a.numerator < 2n) {
          throw new FormulaError("Der Wurzelindex muss eine ganze Zahl ab 2 sein", position(first));
        }
        return rootValue(scalarValue(evaluateRow(second, context), position(second), context), a.numerator, position(second), exactRadicals);
      default:
        throw new FormulaError("Unbekannte Formel", at);
    }
  }

  const functions = new Map();
  const functionGroup = {
    common: "Potenzen und Logarithmen", angles: "Winkel und Trigonometrie",
    hyperbolic: "Hyperbelfunktionen", discrete: "Kombinatorik und Zahlen",
    analysis: "Numerische Analysis", constants: "Konstanten",
  };
  const named = (name, args) => "\\operatorname{" + name + "}" + parentheses(args.join(";\\,"));
  const stringCall = name => args => named(name, args);

  function register(group, id, label, slots, tex, calculate, options = {}) {
    functions.set(id, { id, group, label, slots, tex, calculate, ...options });
  }

  for (const [operation, name, label] of [
    ["sum", "Sum", "Summe"], ["mean", "Mean", "Mittelwert"], ["min", "Min", "Minimum"], ["max", "Max", "Maximum"],
  ]) {
    register("Tabellenkalkulation", "sheet-" + operation, label, ["Zellbereich"], stringCall(name),
      (node, context) => calculateSheetAggregate(operation, node, context), { calculationMode: "spreadsheet" });
  }

  function scalarFunction(group, id, label, slots, tex, calculate, options = {}) {
    register(group, id, label, slots, tex, (node, context, at) => {
      const positions = node.fields.map(row => position(row));
      const values = node.fields.map((row, index) => {
        const value = evaluateRow(row, context);
        return options.raw ? value : scalarValue(value, positions[index], context);
      });
      return calculate(values, positions, context, at);
    }, options);
  }

  const common = functionGroup.common;
  const angles = functionGroup.angles;
  const hyperbolic = functionGroup.hyperbolic;
  const discrete = functionGroup.discrete;
  const analysis = functionGroup.analysis;
  const argument = ["Argument"];

  const periodicCommands = new Set(["periodic", "periodicMixed"]);
  for (const [id, label, slots] of [
    ["periodic", "Rein periodische Dezimalzahl", ["Ganzzahl", "Periode"]],
    ["periodicMixed", "Gemischt periodische Dezimalzahl", ["Ganzzahl", "Vorperiode", "Periode"]],
  ]) {
    register(common, id, label, slots, parts => parts[0] + "{,}" +
      parts.slice(1, -1).join("") + "\\overline{" + parts.at(-1) + "}", node => {
      const [whole, preperiod, period] = node.fields.map(field => {
        const digits = field.items.join("");
        if (!/^\d{1,15}$/.test(digits)) {
          throw new FormulaError("Gib 1 bis 15 Ziffern in dieses Feld ein", position(field));
        }
        return digits;
      });
      const tail = period ?? preperiod;
      const prefix = period ? preperiod : "";
      const cycle = 10n ** BigInt(tail.length) - 1n;
      return fraction(BigInt(whole + prefix) * cycle + BigInt(tail), 10n ** BigInt(prefix.length) * cycle);
    }, { calculationMode: "real" });
  }
  scalarFunction(common, "mixedFraction", "Gemischter Bruch", ["Ganzzahl", "Zähler", "Nenner"],
    ([whole, top, bottom], linear) => linear ? parentheses(whole + "+" + top + "\\mathbin{:}" + bottom)
      : whole + "\\,\\frac{" + top + "}{" + bottom + "}", ([whole, top, bottom], [at, topAt, bottomAt]) => {
      const n = integer(whole, at);
      const a = integer(top, topAt), b = integer(bottom, bottomAt);
      if (n < 0n) throw new FormulaError("Setze ein Minus vor den gemischten Bruch", at);
      if (b <= 0n) throw new FormulaError("Der Nenner muss positiv sein", bottomAt);
      if (a < 0n || a >= b) throw new FormulaError("Der Zähler muss zwischen 0 und Nenner − 1 liegen", topAt);
      return fraction(n * b + a, b);
    }, { calculationMode: "real" });
  register(common, "pi", "Kreiszahl Pi", [], () => "\\pi", () => piValue(fraction(1n)));
  register(common, "euler", "Eulersche Zahl", [], () => "\\mathrm{e}", () => ({ euler: true }));
  scalarFunction(common, "exp", "Exponentialfunktion", ["Exponent"], ([x], linear) =>
    linear ? named("exp", [x]) : "\\mathrm{e}^{" + x + "}", ([x], [at]) => {
    if (isZero(x)) return fraction(1n);
    if (isExact(x) && x.numerator === 1n && x.denominator === 1n) return { euler: true };
    return approximate(Math.exp(asNumber(x, at)), at);
  });
  scalarFunction(common, "tenPower", "Zehnerpotenz", ["Exponent"], ([x], linear) =>
    linear ? "10\\mathbin{\\text{\\textasciicircum}}" + parentheses(x) : "10^{" + x + "}",
  ([x], [at]) => powerValue(fraction(10n), x, at, at));
  scalarFunction(common, "reciprocal", "Kehrwert", argument, ([value], linear) =>
    parentheses(value) + (linear ? "\\mathbin{\\text{\\textasciicircum}}(-1)" : "^{-1}"),
  ([value], [at], context) => applyOperator("/", fraction(1n), value, at, context), { capture: true });
  scalarFunction(common, "ln", "Natürlicher Logarithmus", argument, stringCall("ln"), ([x], [at]) => {
    if (x.euler) return fraction(1n);
    if (isExact(x) && x.numerator === 1n && x.denominator === 1n) return fraction(0n);
    const number = asNumber(x, at);
    if (number <= 0) throw new FormulaError("Logarithmusargument muss positiv sein", at);
    return approximate(Math.log(number), at);
  });
  scalarFunction(common, "log10", "Zehnerlogarithmus", argument, stringCall("log"),
    ([x], [at]) => logarithm(x, fraction(10n), at, at));
  scalarFunction(common, "logBase", "Logarithmus mit Basis", ["Basis", "Argument"], ([base, x], linear) =>
    linear ? named("log", [base, x]) : "\\log_{" + base + "}" + parentheses(x),
  ([base, x], [baseAt, at]) => logarithm(x, base, at, baseAt));

  for (const [id, label, inverseLabel] of [
    ["sin", "Sinus", "Arkussinus"], ["cos", "Kosinus", "Arkuskosinus"], ["tan", "Tangens", "Arkustangens"],
  ]) {
    scalarFunction(angles, id, label, ["Winkel"], stringCall(id),
      ([value], [at], context) => trig(id, value, at, context), { raw: true });
    const inverse = "a" + id;
    scalarFunction(angles, inverse, inverseLabel, argument, ([value]) => "\\arc" + id + parentheses(value),
      ([value], [at]) => inverseTrig(inverse, value, at));
  }
  for (const [id, label] of [["deg", "Winkel in Grad"], ["rad", "Winkel im Bogenmaß"], ["gon", "Winkel in Gon"]]) {
    scalarFunction(angles, id, label, ["Winkelwert"], ([x]) => parentheses(x) + "\\," + angleSymbols[id],
      ([value]) => ({ angle: value, unit: id }), { capture: true });
  }
  scalarFunction(angles, "dms", "Grad, Minuten, Sekunden",
    ["Grad", "Minuten", "Sekunden"], ([d, m, s]) => d + "{}^\\circ " + m + "{}^\\prime " + s + "{}^{\\prime\\prime}",
    ([d, m, s], [dAt, mAt, sAt], context) => {
      const degrees = integer(d, dAt);
      const minutes = boundedInteger(m, 0n, 59n, mAt, "Minuten");
      const seconds = asNumber(s, sAt);
      if (seconds < 0 || seconds >= 60) throw new FormulaError("Sekunden müssen zwischen 0 und 60 liegen", sAt);
      const minuteValue = applyOperator("+", fraction(absolute(degrees)), fraction(minutes, 60n), mAt, context);
      const secondValue = applyOperator("/", s, fraction(3600n), sAt, context);
      const total = applyOperator("+", minuteValue, secondValue, sAt, context);
      return { angle: degrees < 0n ? negate(total, dAt) : total, unit: "deg" };
    });
  scalarFunction(angles, "polar", "Kartesisch nach polar", ["x", "y"], stringCall("Pol"), ([x, y], [xAt, yAt], context) => {
    const a = asNumber(x, xAt);
    const b = asNumber(y, yAt);
    if (a === 0 && b === 0) throw new FormulaError("Der Nullpunkt hat keinen Polarwinkel", xAt);
    const added = applyOperator("+", applyOperator("*", x, x, xAt, context), applyOperator("*", y, y, yAt, context), xAt, context);
    const radius = rootValue(added, 2n, xAt);
    const direction = b === 0 ? piValue(fraction(a > 0 ? 0n : 1n))
      : a === 0 ? piValue(fraction(b > 0 ? 1n : -1n, 2n)) : approximate(Math.atan2(b, a), xAt);
    return { primary: radius, items: [["r", radius], ["\\theta", { angle: direction, unit: "rad" }]], coordinates: true };
  });
  scalarFunction(angles, "cartesian", "Polar nach kartesisch", ["Radius", "Winkel"], stringCall("Rec"), ([r, angle], [rAt, at], context) => {
    const radius = scalarValue(r, rAt, context);
    if (asNumber(radius, rAt) < 0) throw new FormulaError("Der Radius darf nicht negativ sein", rAt);
    const x = applyOperator("*", radius, trig("cos", angle, at, context), at, context);
    const y = applyOperator("*", radius, trig("sin", angle, at, context), at, context);
    return { primary: x, items: [["x", x], ["y", y]], coordinates: true };
  }, { raw: true });

  for (const [id, label] of [
    ["sinh", "Sinus hyperbolicus"], ["cosh", "Kosinus hyperbolicus"], ["tanh", "Tangens hyperbolicus"],
    ["asinh", "Areasinus"], ["acosh", "Areakosinus"], ["atanh", "Areatangens"],
  ]) {
    scalarFunction(hyperbolic, id, label, argument, stringCall(id), ([value], [at]) => {
      const x = asNumber(value, at);
      if (id === "acosh" && x < 1) throw new FormulaError("Argument muss mindestens 1 sein", at);
      if (id === "atanh" && Math.abs(x) >= 1) throw new FormulaError("Argument muss zwischen −1 und 1 liegen", at);
      if (isZero(value)) return fraction(id === "cosh" ? 1n : 0n);
      if (id === "acosh" && isExact(value) && value.numerator === value.denominator) return fraction(0n);
      return approximate(Math[id](x), at);
    });
  }

  scalarFunction(discrete, "abs", "Absolutwert", argument, ([x]) => "\\left|" + x + "\\right|",
    ([value], [at]) => {
      const sign = isExact(value) ? value.numerator : value.pi ? value.pi.numerator : asNumber(value, at);
      return sign < 0 ? negate(value, at) : value;
    });
  scalarFunction(discrete, "percent", "Prozent", argument, ([x]) => parentheses(x) + "\\%",
    ([value], [at], context) => applyOperator("/", value, fraction(100n), at, context), { capture: true });
  scalarFunction(discrete, "factorial", "Fakultät", ["n"], ([x]) => parentheses(x) + "!", ([value], [at]) => {
    const n = boundedInteger(value, 0n, 1000n, at, "n");
    let product = 1n;
    for (let i = 2n; i <= n; i++) product *= i;
    return fraction(product);
  }, { capture: true });
  function combination(n, r) {
    const k = r > n - r ? n - r : r;
    let result = 1n;
    for (let i = 1n; i <= k; i++) result = result * (n - i + 1n) / i;
    return result;
  }

  for (const [id, label] of [["permutation", "Permutationen"], ["combination", "Kombinationen"]]) {
    const combinations = id === "combination";
    scalarFunction(discrete, id, label, ["n", "r"], ([n, r]) => combinations
      ? "\\binom{" + n + "}{" + r + "}" : named("nPr", [n, r]), ([a, b], [at, rightAt]) => {
      const n = boundedInteger(a, 0n, 10000n, at, "n");
      const r = boundedInteger(b, 0n, n, rightAt, "r");
      if (combinations) return fraction(combination(n, r));
      if (r > 2500n) throw new FormulaError("Permutation außerhalb des Rechenbereichs", rightAt);
      let result = 1n;
      for (let i = 1n; i <= r; i++) result *= n - i + 1n;
      return fraction(result);
    });
  }

  scalarFunction(discrete, "gcd", "Größter gemeinsamer Teiler", ["a", "b"], stringCall("ggT"),
    ([a, b], [left, right]) => fraction(gcd(integer(a, left), integer(b, right))));
  scalarFunction(discrete, "lcm", "Kleinstes gemeinsames Vielfaches", ["a", "b"], stringCall("kgV"),
    ([a, b], [left, right]) => {
      const n = integer(a, left);
      const m = integer(b, right);
      return fraction(n === 0n || m === 0n ? 0n : absolute(n / gcd(n, m) * m));
    });
  scalarFunction(discrete, "remainder", "Division mit Rest", ["Dividend", "Divisor"], stringCall("DivRest"),
    ([a, b], [left, right]) => {
      const n = integer(a, left);
      const d = integer(b, right);
      if (d === 0n) throw new FormulaError("Division durch 0", right);
      const rest = (n % absolute(d) + absolute(d)) % absolute(d);
      const quotient = fraction((n - rest) / d);
      return { primary: quotient, items: [["q", quotient], ["r", fraction(rest)]] };
    });
  scalarFunction(discrete, "primeFactors", "Primfaktorzerlegung", ["Positive Ganzzahl"], stringCall("Faktoren"), ([a], [at]) => {
    const n = boundedInteger(a, 1n, 9999999999n, at, "Ganzzahl");
    let rest = n;
    const factors = [];
    // The ten-digit input limit keeps trial division bounded.
    for (let divisor = 2n; divisor * divisor <= rest; divisor += divisor === 2n ? 1n : 2n) {
      let count = 0;
      while (rest % divisor === 0n) {
        rest /= divisor;
        count++;
      }
      if (count) factors.push(divisor + (count > 1 ? "^{" + count + "}" : ""));
    }
    if (rest > 1n) factors.push(rest.toString());
    return { primary: fraction(n), factors: factors.join("\\cdot ") || "1" };
  });
  for (const [id, label, symbol] of [["trunc", "Ganzzahlteil", "Int"], ["floor", "Abrunden", "floor"]]) {
    scalarFunction(discrete, id, label, argument, id === "floor"
      ? ([x]) => "\\left\\lfloor " + x + "\\right\\rfloor" : stringCall(symbol),
    ([value], [at]) => {
      const exact = numericFraction(value, at);
      const quotient = exact.numerator / exact.denominator;
      const adjustment = id === "floor" && exact.numerator < 0n && exact.numerator % exact.denominator !== 0n ? 1n : 0n;
      return fraction(quotient - adjustment);
    });
  }
  scalarFunction(discrete, "round", "Runden auf Stellen", ["Wert", "Nachkommastellen"], stringCall("Rund"),
    ([value, places], [at, digitsAt]) => roundAt(numericFraction(value, at),
      Number(boundedInteger(places, -15n, 15n, digitsAt, "Stellenzahl"))));
  scalarFunction(discrete, "roundDisplay", "Auf Anzeigeformat runden", argument, stringCall("Rnd"),
    ([value], [at], context) => {
      const exact = numericFraction(value, at);
      return roundAt(exact, displayPlaces(exact, context));
    });
  register(discrete, "random", "Zufallszahl", [], () => "\\operatorname{Zufall}()", () =>
    fraction(BigInt(Math.floor(Math.random() * 1000)), 1000n));
  scalarFunction(discrete, "randomInt", "Ganze Zufallszahl", ["Untergrenze", "Obergrenze"], stringCall("ZufallInt"),
    ([a, b], [left, right]) => {
      const low = boundedInteger(a, -9999999999n, 9999999999n, left, "Untergrenze");
      const high = boundedInteger(b, low, 9999999999n, right, "Obergrenze");
      return fraction(low + BigInt(Math.floor(Math.random() * Number(high - low + 1n))));
    });

  function finiteSum(node, context, product) {
    const [lower, upper, expression] = node.fields;
    const start = integer(evaluateRow(lower, context), position(lower));
    const end = integer(evaluateRow(upper, context), position(upper));
    if (end < start || end - start >= 10000n) {
      throw new FormulaError("Der Bereich muss 1 bis 10 000 ganzzahlige Schritte enthalten", position(upper));
    }
    const at = position(expression);
    let value = fraction(product ? 1n : 0n);
    for (let x = start; x <= end; x++) {
      const term = evaluateRow(expression, usingX(context, fraction(x)));
      value = applyOperator(product ? "*" : "+", value, term, at, context);
      if (isExact(value) && Math.max(value.numerator.toString().length, value.denominator.toString().length) > 10000) {
        throw new FormulaError("Ergebnis außerhalb des Rechenbereichs", at);
      }
    }
    return value;
  }

  for (const [id, label, command] of [["sum", "Summe", "\\sum"], ["product", "Produkt", "\\prod"]]) {
    register(analysis, id, label, ["Untere Grenze", "Obere Grenze", "Term in x"], ([a, b, x], linear) =>
      linear ? named(label.toLowerCase(), [a, b, x]) : command + "_{x=" + a + "}^{" + b + "}" + parentheses(x),
    (node, context) => finiteSum(node, context, id === "product"));
  }

  register(analysis, "integral", "Bestimmtes Integral", ["Untere Grenze", "Obere Grenze", "Integrand in x"], ([a, b, x], linear) =>
    linear ? named("int", [a, b, x]) : "\\int_{" + a + "}^{" + b + "}" + x + "\\,\\mathrm{d}x",
  (node, context) => {
    const [lower, upper, expression] = node.fields;
    const a = asNumber(evaluateRow(lower, context), position(lower), context);
    const b = asNumber(evaluateRow(upper, context), position(upper), context);
    const at = position(expression);
    const sample = t => asNumber(evaluateRow(expression, usingX(context, approximate(t, at))), at, context);
    return numericalIntegral(sample, a, b, at);
  });
  register(analysis, "derivative", "Ableitung an einer Stelle", ["Stelle", "Term in x"], ([a, x], linear) =>
    linear ? named("ableitung", [a, x]) : "\\left.\\frac{\\mathrm{d}}{\\mathrm{d}x}" + parentheses(x) + "\\right|_{x=" + a + "}",
  (node, context) => {
    const [input, expression] = node.fields;
    const at = position(expression);
    const x = asNumber(evaluateRow(input, context), position(input), context);
    return numericalDerivative(t => asNumber(evaluateRow(expression, usingX(context, approximate(t, at))), at, context), x, at);
  });
  register(analysis, "solve", "Gleichung numerisch lösen", ["Linke Seite in x", "Rechte Seite in x", "Startwert"],
    ([left, right, start]) => named("solve", [left + "=" + right, "x_0=" + start]), (node, context) => {
      const [left, right, start] = node.fields;
      const a = asNumber(evaluateRow(start, context), position(start), context);
      const sample = x => {
        const inner = usingX(context, approximate(x, position(start)));
        const first = asNumber(evaluateRow(left, inner), position(left), context);
        const second = asNumber(evaluateRow(right, inner), position(right), context);
        return asNumber(approximate(first - second, position(left)), position(left));
      };
      return numericalSolve(sample, a, position(start));
    });

  for (const [id, tex, label, value, unit, exact] of constants) {
    register(functionGroup.constants, "constant:" + id, label, [], () => tex,
      () => ({ primary: exact ? decimalFraction(value) : { approximation: Number(value) }, unit }),
      { reference: { value, unit, exact, source: id === "t" ? unitSource : constantSource, date: id === "t" ? "NIST SP 811 (2008)" : "CODATA 2010" } });
  }
  for (const [group, entries] of conversions) {
    for (const [from, to, factor, offset = "0"] of entries) {
      for (const reverse of [false, true]) {
        const input = reverse ? to : from;
        const output = reverse ? from : to;
        const id = "convert:" + from + ":" + to + ":" + Number(reverse);
        scalarFunction("Einheiten · " + group, id, unitName(input) + " nach " + unitName(output), ["Wert"],
          ([x]) => parentheses(x) + unitTex(input) + "\\longrightarrow" + unitTex(output),
          ([x], [at], context) => {
            const scale = typeof factor === "number" ? approximate(factor, at) : fractionValue(factor);
            const shift = fractionValue(offset);
            const value = reverse
              ? applyOperator("/", applyOperator("-", x, shift, at, context), scale, at, context)
              : applyOperator("+", applyOperator("*", x, scale, at, context), shift, at, context);
            return { primary: value, unit: output };
          }, { capture: true, reference: { source: unitSource, date: "NIST SP 811 (2008)", factor, offset, reverse } });
      }
    }
  }

  register("Speicher", "ans", "Letztes Ergebnis", [], () => "\\operatorname{Ans}",
    (node, context) => context.ans);
  for (const name of scientificVariables) {
    register("Speicher", "var:" + name, "Variable " + name, [], () => name, (node, context) =>
      name === "x" && context.x ? context.x : context.values.get(name) ?? fraction(0n));
  }


  const complexGroup = "Komplexe Zahlen";
  const complexOnly = { calculationMode: "complex" };
  register(complexGroup, "i", "Imaginäre Einheit i", [], () => "i",
    () => complexValue(fraction(0n), fraction(1n)), complexOnly);
  scalarFunction(complexGroup, "polarComplex", "Polare Zahl", ["Betrag", "Winkel"],
    ([radius, angle]) => radius + "\\mathbin{\\angle}" + angle,
    complexFromPolar, { ...complexOnly, raw: true, capture: true, encloseSlots: true });
  for (const [id, label, tex, calculate] of [
    ["realPart", "Realteil", stringCall("Re"), value => complexParts(value).real],
    ["imaginaryPart", "Imaginärteil", stringCall("Im"), value => complexParts(value).imaginary],
    ["complexAbs", "Betrag", ([value]) => "\\left|" + value + "\\right|", complexMagnitude],
    ["complexArg", "Argument", stringCall("arg"), complexArgument],
    ["conjugate", "Konjugierte Zahl", ([value]) => "\\overline{" + value + "}", (value, at) => {
      const { real, imaginary } = complexParts(value);
      return complexValue(real, negate(imaginary, at));
    }],
  ]) {
    scalarFunction(complexGroup, id, label, argument, tex,
      ([value], [at], context) => calculate(value, at, context), complexOnly);
  }

  function formatRadicals(value, settings, at) {
    const parts = [];
    for (const [index, coefficient] of value.radicals.entries()) {
      if (isZero(coefficient)) continue;
      const { numerator: n, denominator: d } = coefficient;
      const sign = n < 0n ? "-" : parts.length ? "+" : "";
      if (index === 0) {
        parts.push(sign + formatValue(fraction(absolute(n), d), settings, at).tex);
        continue;
      }
      const root = "\\sqrt{" + radicalBasis[index] + "}";
      const top = (absolute(n) === 1n ? "" : absolute(n)) + root;
      const tex = d === 1n ? top : settings.mode === "linear"
        ? top + "\\mathbin{:}" + d : "\\frac{" + top + "}{" + d + "}";
      parts.push(sign + tex);
    }
    return { tex: parts.join(""), rounded: false, compound: parts.length > 1 };
  }

  function formatComplex(value, settings, at) {
    const { real, imaginary } = value.complex;
    if (settings.complexForm === "polar") {
      const radius = formatValue(complexMagnitude(value, at, settings), settings, at);
      if (isZero(value)) return radius;
      const angle = formatValue(complexArgument(value, at, settings), settings, at);
      return { tex: radius.tex + "\\mathbin{\\angle}" + angle.tex, rounded: radius.rounded || angle.rounded };
    }
    if (isZero(imaginary)) return formatValue(real, settings, at);
    const negative = componentSign(imaginary, at) < 0;
    const magnitude = negative ? negate(imaginary, at) : imaginary;
    const coefficient = formatValue(magnitude, settings, at);
    const unitCoefficient = isExact(magnitude) && magnitude.numerator === magnitude.denominator;
    const imaginaryTex = (unitCoefficient ? "" : coefficient.compound ? parentheses(coefficient.tex) : coefficient.tex) + "i";
    if (isZero(real)) return { tex: (negative ? "-" : "") + imaginaryTex, rounded: coefficient.rounded };
    const realPart = formatValue(real, settings, at);
    return { tex: realPart.tex + (negative ? "-" : "+") + imaginaryTex, rounded: realPart.rounded || coefficient.rounded };
  }

  scalarFunction("Bitoperationen", "baseNot", "Bitweises Komplement (NOT)", argument, stringCall("NOT"),
    ([value], [at]) => signedWord(~requireWord(value, at)), { calculationMode: "base", capture: true });
  scalarFunction("Bitoperationen", "baseNeg", "Arithmetische Negation", argument, stringCall("Neg"),
    ([value], [at]) => checkedWord(-requireWord(value, at), at), { calculationMode: "base", capture: true });

  for (const size of [2, 3]) {
    const fields = Array.from({ length: size }, (_, index) => "Komponente " + (index + 1));
    scalarFunction(vectorGroup, "vector" + size, size + "D-Vektor", fields, vectorTex,
      vectorFromComponents,
      { ...vectorOnly, componentFields: true });
  }
  scalarFunction(vectorGroup, "vectorAbs", "Vektorbetrag", argument,
    ([value]) => "\\left\\lVert" + value + "\\right\\rVert",
    ([value], [at], context) => vectorMagnitude(value, at, context), vectorOnly);
  scalarFunction(vectorGroup, "vectorAngle", "Winkel zwischen Vektoren", ["Erster Vektor", "Zweiter Vektor"], stringCall("Winkel"),
    ([a, b], positions, context) => vectorAngle(a, b, positions, context), vectorOnly);
  scalarFunction(vectorGroup, "vectorUnit", "Vektor normieren", argument, stringCall("Normieren"),
    ([value], [at], context) => normalizeVector(value, at, context), vectorOnly);
  for (const name of [...vectorSlots, "VctAns"]) {
    register("Vektorspeicher", "vct:" + name, name, [], () => "\\mathrm{" + name + "}", (node, context, at) => {
      const value = name === "VctAns" ? context.vectorAns : context.vectorMemory.get(name);
      if (!value) throw new FormulaError(name + " enthält noch keinen Vektor", at);
      return value;
    }, { ...vectorOnly, description: name === "VctAns" ? "Letztes Vektorergebnis" : "Vektorspeicher " + name.slice(3) });
  }

  for (const rows of matrixSizes) {
    for (const columns of matrixSizes) {
      const fields = Array.from({ length: rows * columns }, (_, index) =>
        "Zeile " + (Math.floor(index / columns) + 1) + ", Spalte " + (index % columns + 1));
      scalarFunction(matrixGroup, matrixCommand(rows, columns), "Matrix " + rows + " × " + columns, fields,
        (parts, linear) => matrixTex(matrixRows(parts, columns), linear),
        (values, positions) => matrixValue(matrixRows(values.map((value, index) =>
          requireRealComponent(value, positions[index])), columns)),
        { ...matrixOnly, matrixColumns: columns, hiddenInMenu: true });
    }
  }

  for (const [id, label, name, operation] of [
    ["matrixDet", "Determinante", "det", "determinant"],
    ["matrixInv", "Inverse Matrix", "Inv", "inverse"],
    ["matrixRef", "Zeilenstufenform", "REF", "echelon"],
    ["matrixRref", "Reduzierte Zeilenstufenform", "RREF", "reduced"],
  ]) {
    scalarFunction(matrixGroup, id, label, argument, stringCall(name), ([value], [at], context) =>
      eliminateMatrix(operation === "determinant" || operation === "inverse"
        ? squareMatrix(value, at) : requireMatrix(value, at), operation, at, context),
    { ...matrixOnly, capture: true });
  }
  scalarFunction(matrixGroup, "matrixTranspose", "Transponierte Matrix", argument, stringCall("Transp"),
    ([value], [at]) => matrixValue(transposeMatrix(requireMatrix(value, at))), { ...matrixOnly, capture: true });
  scalarFunction(matrixGroup, "matrixAbs", "Elementweise Beträge", argument, stringCall("Abs"),
    ([value], [at]) => matrixValue(requireMatrix(value, at).map(row => row.map(entry =>
      componentSign(entry, at) < 0 ? negate(entry, at) : entry))), { ...matrixOnly, capture: true });
  scalarFunction(matrixGroup, "matrixIdentity", "Einheitsmatrix", ["Ordnung"], stringCall("I"),
    ([size], [at]) => identityMatrix(Number(boundedInteger(size, 1n, 4n, at, "Ordnung"))), matrixOnly);
  for (const name of [...matrixSlots, "MatAns"]) {
    register("Matrixspeicher", "mat:" + name, name, [], () => "\\mathrm{" + name + "}", (node, context, at) => {
      const value = name === "MatAns" ? context.matrixAns : context.matrixMemory.get(name);
      if (!value) throw new FormulaError(name + " enthält noch keine Matrix", at);
      return value;
    }, { ...matrixOnly, description: name === "MatAns" ? "Letztes Matrixergebnis" : "Matrixspeicher " + name.slice(3) });
  }

  function numberTex(text) {
    const [mantissa, exponent] = text.split("e");
    const value = mantissa.replace(".", "{,}");
    return exponent === undefined ? value : value + "\\cdot 10^{" + exponent + "}";
  }

  function periodicDecimal(value) {
    const magnitude = absolute(value.numerator);
    const denominator = value.denominator;
    const integer = (value.numerator < 0n ? "-" : "") + (magnitude / denominator);
    let remainder = magnitude % denominator;
    if (!remainder) return integer;

    const seen = new Map(), digits = [];
    while (remainder && !seen.has(remainder)) {
      if (digits.length === 40) return null;
      seen.set(remainder, digits.length);
      const next = remainder * 10n;
      digits.push(String(next / denominator));
      remainder = next % denominator;
    }
    const start = seen.get(remainder);
    return integer + "{,}" + (start === undefined ? digits.join("") :
      digits.slice(0, start).join("") + "\\overline{" + digits.slice(start).join("") + "}");
  }

  function formatValue(value, settings, at) {
    if (value.distributionInfinity) return { tex: (value.distributionInfinity < 0 ? "-" : "") + "\\infty", rounded: false };
    if (isWord(value)) return { tex: wordTex(value.word, settings.radix), rounded: false };
    if (value.matrix) {
      const parts = value.matrix.map(row => row.map(entry => formatValue(entry, settings, at)));
      return { tex: matrixTex(parts.map(row => row.map(part => part.tex)), settings.mode === "linear"),
        rounded: parts.some(row => row.some(part => part.rounded)) };
    }
    if (value.vector) {
      const parts = value.vector.map(component => formatValue(component, settings, at));
      return { tex: vectorTex(parts.map(part => part.tex), settings.mode === "linear"),
        rounded: parts.some(part => part.rounded) };
    }
    if (value.complex) return formatComplex(value, settings, at);
    if (value.angle) {
      const converted = angleIn(value.angle, value.unit, settings.angleUnit, at);
      const formatted = formatValue(converted, settings, at);
      return { ...formatted, tex: formatted.tex + "\\," + angleSymbols[settings.angleUnit] };
    }
    if (value.primary) {
      const formatted = formatValue(value.primary, settings, at);
      return { ...formatted, tex: formatted.tex + unitTex(value.unit) };
    }
    const showFraction = ["fraction", "mixed"].includes(settings.resultMode) && settings.notation === "norm";
    if (settings.resultMode === "periodic" && settings.notation === "norm" && isExact(value)) {
      const tex = periodicDecimal(value);
      if (tex !== null) return { tex, rounded: false };
    }
    if (showFraction && value.radicals) return formatRadicals(value, settings, at);
    if (showFraction && value.euler) return { tex: "\\mathrm{e}", rounded: false };
    if (showFraction && value.pi) {
      const { numerator, denominator } = value.pi;
      const sign = numerator < 0n ? "-" : "";
      const magnitude = absolute(numerator);
      const top = (magnitude === 1n ? "" : magnitude.toString()) + "\\pi";
      if (denominator === 1n) return { tex: sign + top, rounded: false };
      const division = settings.mode === "linear" ? top + "\\mathbin{:}" + denominator : "\\frac{" + top + "}{" + denominator + "}";
      return { tex: sign + division, rounded: false };
    }

    if (showFraction && isExact(value)) {
      const { numerator, denominator } = value;
      if (denominator === 1n) return { tex: numerator.toString(), rounded: false };

      const sign = numerator < 0n ? "-" : "";
      const magnitude = absolute(numerator);
      if (settings.resultMode === "mixed" && magnitude > denominator) {
        const integer = magnitude / denominator;
        const remainder = magnitude % denominator;
        const tex = settings.mode === "linear" ?
          parentheses(integer + "+" + remainder + "\\mathbin{:}" + denominator) :
          integer + "\\,\\frac{" + remainder + "}{" + denominator + "}";
        return { tex: sign + tex, rounded: false };
      }
      const n = magnitude.toString();
      const d = denominator.toString();
      const div = settings.mode === "linear" ? n + "\\mathbin{:}" + d : "\\frac{" + n + "}{" + d + "}";
      return { tex: sign + div, rounded: false };
    }
    const exact = numericFraction(value, at);
    const text = displayDecimal(exact, settings);
    return { tex: numberTex(text), rounded: !isExact(value) || compareFractions(decimalFraction(text), exact) !== 0 };
  }

  function resultInputText(value, settings) {
    const at = settings.cursor;
    value = scalarValue(value, at, settings);
    if (value.vector) return value.vector.map(component => resultInputText(component, settings)).join(";");

    if (settings.notation === "norm" && settings.resultMode !== "decimal") {
      const rational = ({ numerator, denominator }) => denominator === 1n
        ? String(numerator) : numerator + "/" + denominator;
      if (isExact(value)) return rational(value);
      if (value.euler) return "e";
      if (value.pi) return value.pi.numerator === value.pi.denominator ? "pi" : rational(value.pi) + "*pi";
      if (value.radicals) {
        const terms = [];
        for (const [index, coefficient] of value.radicals.entries()) {
          const { numerator, denominator } = coefficient;
          if (!numerator) continue;
          const magnitude = absolute(numerator);
          const factor = rational(fraction(magnitude, denominator));
          const term = index === 0 ? factor : (magnitude === denominator ? "" : factor + "*") + "sqrt(" + radicalBasis[index] + ")";
          terms.push((numerator < 0n ? "-" : terms.length ? "+" : "") + term);
        }
        return terms.join("") || "0";
      }
    }
    return displayDecimal(numericFraction(value, at), settings).replace(".", ",");
  }

  function formatEquationRoot(value, settings, at, approximateInput) {
    if (!value.formula) return formatValue(value, settings, at);
    const { center, radicand, sign, imaginary } = value.formula;
    if (approximateInput || !["fraction", "mixed"].includes(settings.resultMode) || settings.notation !== "norm") {
      const [x, y] = rootPartsAsNumbers(value, at);
      const real = approximate(x, at);
      return formatValue(imaginary ? complexValue(real, approximate(y, at)) : real, settings, at);
    }
    const root = "\\sqrt{" + formatValue(radicand, settings, at).tex + "}" + (imaginary ? "i" : "");
    const offset = isZero(center) ? "" : formatValue(center, settings, at).tex;
    return { tex: offset + (sign < 0 ? "-" : offset ? "+" : "") + root, rounded: false };
  }

  function inequalityResultTex({ boundaries, intervals }, editor) {
    if (!intervals.length) return "\\mathcal{L}=\\varnothing";
    if (intervals[0].lower === null && intervals[0].upper === null) return "\\mathcal{L}=\\mathbb{R}";

    const exact = { mode: editor.mode, notation: "norm", resultMode: "fraction" };
    const decimal = { ...exact, resultMode: "decimal" };
    const definitions = new Map();
    const greek = ["\\alpha", "\\beta", "\\gamma", "\\delta"];
    const endpoint = index => {
      const { value, numerical, point } = boundaries[index];
      if (!numerical) return formatEquationRoot(value, exact, editor.cursor, false).tex;
      if (!definitions.has(index)) {
        const symbol = greek[definitions.size];
        const tex = formatValue(point, decimal, editor.cursor).tex;
        definitions.set(index, { symbol, tex });
      }
      return definitions.get(index).symbol;
    };
    const pieces = intervals.map(({ lower, upper, closed }) => {
      if (lower === upper) return "\\left\\{" + endpoint(lower) + "\\right\\}";
      const start = lower === null ? "-\\infty" : endpoint(lower);
      const end = upper === null ? "\\infty" : endpoint(upper);
      const left = closed && lower !== null ? "[" : "]";
      const right = closed && upper !== null ? "]" : "[";
      return "\\left" + left + start + ";\\," + end + "\\right" + right;
    });
    const set = pieces.length === 1 ? "\\mathcal{L}=" + pieces[0] :
      "\\begin{aligned}\\mathcal{L}&=" + pieces.join("\\\\&\\quad\\cup\\,") + "\\end{aligned}";
    if (!definitions.size) return set;
    const lines = [...definitions.values()].map(({ symbol, tex }) => symbol + "\\approx " + tex);
    return "\\begin{gathered}" + [set, ...lines].join("\\\\") + "\\end{gathered}";
  }

  function equationResultTex(result, editor) {
    if (result.comparison !== undefined) return inequalityResultTex(result, editor);
    const { approximateInput, status, variables, free, roots, vertex } = result;
    const at = editor.cursor;
    const settings = approximateInput ? { ...editor, resultMode: "decimal" } : editor;
    const format = value => formatValue(value, settings, at);
    const join = lines => "\\begin{gathered}" + lines.join("\\\\") + "\\end{gathered}";
    const parameter = index => "t_{" + index + "}";
    if (status === "inconsistent") return join(["\\text{Keine Lösung}", "\\mathcal{L}=\\varnothing"]);
    if (status === "nonzero") return "x\\in\\mathbb{R}\\setminus\\{0\\}";
    if (Object.hasOwn(ratioForms, result.type)) {
      const part = format(result.value);
      return "x" + (approximateInput || part.rounded ? "\\approx " : "=") + part.tex;
    }
    if (variables) {
      const lines = variables.map(({ constant, terms, parameter: index }, i) => {
        const name = "x_{" + (i + 1) + "}";
        if (index) return name + "=" + parameter(index);
        const first = format(constant);
        let expression = isZero(constant) ? "" : first.tex;
        let rounded = approximateInput || first.rounded;
        for (const [j, coefficient] of terms.entries()) {
          if (isZero(coefficient)) continue;
          const negative = componentSign(coefficient, at) < 0;
          const magnitude = negative ? negate(coefficient, at) : coefficient;
          const part = format(magnitude);
          const unit = isExact(magnitude) && magnitude.numerator === magnitude.denominator;
          expression += (negative ? "-" : expression ? "+" : "") +
            (unit ? "" : part.compound ? parentheses(part.tex) : part.tex) + parameter(j + 1);
          rounded ||= part.rounded;
        }
        return name + (rounded ? "\\approx " : "=") + (expression || "0");
      });
      if (free.length) lines.push(free.map((_, i) => parameter(i + 1)).join(",\\,") + "\\in\\mathbb{R}");
      return join(["\\text{" + (free.length ? "Unendlich viele Lösungen" : "Eindeutige Lösung") + "}", ...lines]);
    }

    let number = 1;
    const lines = roots.map(({ value, multiplicity }) => {
      const part = formatEquationRoot(value, settings, at, approximateInput);
      const name = "x_{" + number + "}";
      number++;
      return name + (approximateInput || part.rounded ? "\\approx " : "=") + part.tex +
        (multiplicity > 1 ? "\\quad\\text{(" + multiplicity + "-fach)}" : "");
    });
    if (vertex) {
      const [x, y] = vertex.map(format);
      lines.push("S" + (approximateInput || x.rounded || y.rounded ? "\\approx " : "=") + parentheses(x.tex + ";\\," + y.tex));
    }
    return join(lines);
  }

  function comparisonResultTex({ status, checks }) {
    const statusText = ({ status, identity }) => {
      if (status === null) return "Prüfung offen";
      if (identity) return status ? "Identität wahr" : "Identität falsch";
      return status ? "Wahr" : "Falsch";
    };
    if (checks.length === 1) return "\\text{" + statusText(checks[0]) + "}";
    const overall = status === null ? "Prüfung offen" : status ? "Kette wahr" : "Kette falsch";
    const lines = checks.map((check, i) =>
      (i + 1) + ".\\quad" + comparisonOperators[check.operator].tex + "\\quad\\text{" + statusText(check) + "}");
    return "\\begin{gathered}\\text{" + overall + "}\\\\" + lines.join("\\\\") + "\\end{gathered}";
  }

  function fieldInGrid(row, node) {
    while (row.owner && row.owner !== node) row = row.owner.parent;
    return row;
  }

  function distributionResultTex(result, editor) {
    const label = distributionVariants[result.variant].tex;
    const valueTex = value => {
      const part = formatValue(value, editor, editor.cursor);
      return (part.rounded ? "\\approx " : "=") + part.tex;
    };
    if (!result.rows) {
      const value = valueTex(result.value);
      return value.startsWith("\\approx")
        ? "\\begin{gathered}" + label + "\\\\" + value + "\\end{gathered}" : label + value;
    }
    const lines = result.rows.map(([k, value]) => k + "&" + valueTex(value));
    return "\\begin{array}{r|l}k&" + label + "\\\\" + lines.join("\\\\") + "\\end{array}";
  }

  const parentheses = tex => "\\left(" + tex + "\\right)";
  const isSimple = row => row.items.length === 0 || row.items.every(isNumberPart) ||
    (row.items.length === 1 && row.items[0].kind !== "power" && row.items[0].kind !== "value");

  function canUseKey(key, profile, calculationMode) {
    if (key.startsWith("fn:")) {
      const command = functions.get(key.slice(3));
      if (!command || profile !== "wissenschaftlich") return false;
      if (calculationMode === "base") return key === "fn:ans" || command.calculationMode === "base";
      if (calculationMode === "spreadsheet" && (key === "fn:ans" || key.startsWith("fn:var:"))) return false;
      return !command.calculationMode || supportsCalculationMode(calculationMode, command.calculationMode);
    }
    if (key === "dot" || key === "cross") return acceptsVectors(profile, calculationMode);
    if (key === "period") return profile === "wissenschaftlich" && calculationMode === "real";
    if (key === "matrix") return profile === "wissenschaftlich" && supportsCalculationMode(calculationMode, "matrix");
    if (gridModes.has(key) || key === "statistics" || key === "spreadsheet") {
      return profile === "wissenschaftlich" && calculationMode === key;
    }
    if (key === "$" || key === ":" || calculationMode === "spreadsheet" && sheetReferenceKey.test(key)) {
      return profile === "wissenschaftlich" && calculationMode === "spreadsheet";
    }
    if (key.startsWith("compare:")) {
      return profile === "wissenschaftlich" && calculationMode === "check" &&
        Object.hasOwn(comparisonOperators, key.slice("compare:".length));
    }
    if (Object.hasOwn(inequalityComparisons, key)) return profile === "wissenschaftlich" && calculationMode === "inequality";
    if (key === "nextField") {
      return profile === "wissenschaftlich" &&
        (gridModes.has(calculationMode) || ["real", "vector", "matrix", "algebra", "statistics"].includes(calculationMode));
    }
    if (calculationMode === "base") {
      return profile === "wissenschaftlich" &&
        (isBaseDigitKey(key) || Object.hasOwn(wordPrecedence, key) || key.startsWith("Arrow") ||
          ["(", ")", "[", "]", "group", "clear", "delete", "="].includes(key));
    }
    if (Object.hasOwn(bitPrecedence, key) || /^[A-F]$/.test(key)) return false;
    return profile === "wissenschaftlich" || !["power", "root", "indexedRoot"].includes(key);
  }

  class FormulaEditor {
    constructor(profile = "wissenschaftlich", calculationMode = "real") {
      this.profile = profile;
      this.calculationMode = profile === "wissenschaftlich" ? calculationMode : "real";
      this.complexForm = "cartesian";
      this.mode = "natural";
      this.resultMode = "fraction";
      this.angleUnit = "deg";
      this.notation = "norm";
      this.digits = 6;
      this.radix = 10;
      this.matrixRows = this.matrixColumns = "2";
      this.ans = this.calculationMode === "base" ? signedWord(0n) : fraction(0n);
      this.values = new Map();
      if (supportsCalculationMode(this.calculationMode, "vector")) {
        this.vectorMemory = new Map();
        this.vectorAns = null;
      }
      if (supportsCalculationMode(this.calculationMode, "matrix")) {
        this.matrixMemory = new Map();
        this.matrixAns = null;
      }
      if (coefficientModes.has(this.calculationMode)) {
        const ratio = this.calculationMode === "ratio";
        this.equationType = ratio ? "numerator" : this.calculationMode === "inequality" ? "polynomial" : "linear";
        this.equationSize = ratio ? null : 2;
        this.equationDrafts = new Map();
      }
      if (this.calculationMode === "distribution") {
        this.distributionVariant = "normalDensity";
        this.distributionList = false;
        this.distributionDrafts = new Map();
      }
      if (this.calculationMode === "statistics") {
        this.statistics = { kind: "single", drafts: { single: statisticDraft(false), paired: statisticDraft(true) } };
      }
      if (this.canUse("spreadsheet")) this.spreadsheet = new Spreadsheet(this);
      this.history = [];
      this.clear();
    }

    canUse(key) {
      return canUseKey(key, this.profile, this.calculationMode);
    }

    clear() {
      if (this.canUse("statistics")) {
        this.statisticInput().row.items.length = 0;
        this.invalidateStatistics();
        this.focusStatisticInput();
        return;
      }
      const previousGrid = this.root?.items[0];
      this.root = newRow(null);
      this.cursor = position(this.root);
      this.result = null;
      this.issue = null;
      if (this.calculationMode === "table") {
        const paired = Boolean(previousGrid?.paired);
        const node = { kind: "valueTable", paired, parent: this.root };
        node.second = newRow(node);
        node.fields = valueTableFields(paired).map(name => name === "g" ? node.second : newRow(node));
        this.root.items.push(node);
        this.cursor = position(node.fields[0]);
      } else if (this.calculationMode === "distribution") {
        const variant = distributionVariants[this.distributionVariant];
        const node = { kind: "distribution", variant: this.distributionVariant, list: this.distributionList, parent: this.root };
        const count = variant.parameters.length + Number(Boolean(variant.discrete));
        node.fields = Array.from({ length: count }, () => newRow(node));
        this.root.items.push(node);
        this.cursor = position(node.fields[0]);
      } else if (this.calculationMode === "check") {
        const node = { kind: "comparison", fields: [], operators: [], parent: this.root };
        const first = newRow(node);
        node.fields.push(first);
        this.root.items.push(node);
        this.cursor = position(first);
      } else if (coefficientModes.has(this.calculationMode)) {
        const type = this.equationType, size = this.equationSize;
        const columns = this.calculationMode === "ratio" ? 3 : size + 1;
        const node = { kind: "equation", type, size, columns, parent: this.root };
        if (this.calculationMode === "inequality") node.comparison = previousGrid?.comparison ?? "<";
        const rows = type === "linear" ? size : 1;
        node.fields = Array.from({ length: rows * columns }, () => newRow(node));
        this.root.items.push(node);
        this.cursor = position(node.fields[0]);
      }
    }

    statisticDraft() {
      return this.statistics.drafts[this.statistics.kind];
    }

    statisticInput() {
      const draft = this.statisticDraft();
      return draft.view === "regression" ? draft.forecasts[draft.direction] :
        draft.rows[draft.selectedRow][draft.selectedColumn];
    }

    canEditStatistics() {
      const { view, fit } = this.statisticDraft();
      return view === "data" || view === "regression" && Boolean(fit);
    }

    focusStatisticInput() {
      const cell = this.statisticInput();
      this.root = cell.row;
      this.setCursor(cell.issue?.at ?? position(cell.row, cell.row.items.length));
      this.issue = cell.issue;
    }

    resetStatisticAnalysis(draft) {
      draft.data = draft.metrics = draft.fit = draft.fitError = draft.fitCell = draft.forecast = null;
    }

    invalidateStatistics() {
      const draft = this.statisticDraft();
      const cell = this.statisticInput();
      cell.value = undefined;
      cell.issue = null;
      this.issue = null;
      draft.forecast = null;
      if (draft.view === "data") this.resetStatisticAnalysis(draft);
    }

    selectStatisticCell(row, column) {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      if (!draft.rows[row] || !visibleStatisticColumns(draft).includes(column)) return;
      draft.view = "data";
      draft.selectedRow = row;
      draft.selectedColumn = column;
      this.focusStatisticInput();
    }

    configureStatistics(kind) {
      if (!this.canUse("statistics") || !Object.hasOwn(this.statistics.drafts, kind)) return;
      this.statistics.kind = kind;
      this.focusStatisticInput();
    }

    toggleStatisticFrequencies() {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      const active = !draft.frequencies;
      const limit = statisticRowLimits[Number(draft.paired) + Number(active)];
      if (draft.rows.slice(limit).some(row => row.some(cell => cell.row.items.length))) {
        this.issue = new FormulaError("Mit dieser Einstellung sind höchstens " + limit + " Zeilen möglich", this.cursor);
        return;
      }
      draft.rows.length = Math.min(draft.rows.length, limit);
      draft.frequencies = active;
      const column = visibleStatisticColumns(draft).includes(draft.selectedColumn) ? draft.selectedColumn : 0;
      this.selectStatisticCell(Math.min(draft.selectedRow, draft.rows.length - 1), column);
      this.resetStatisticAnalysis(draft);
    }

    addStatisticRow() {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      const limit = statisticRowLimits[visibleStatisticColumns(draft).length - 1];
      if (draft.rows.length >= limit) {
        this.issue = new FormulaError("Höchstens " + limit + " Datenzeilen", this.cursor);
        return;
      }
      const index = draft.selectedRow + 1;
      draft.rows.splice(index, 0, statisticRow());
      this.selectStatisticCell(index, 0);
      this.resetStatisticAnalysis(draft);
    }

    deleteStatisticRow() {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      draft.rows.splice(draft.selectedRow, 1);
      if (!draft.rows.length) draft.rows.push(statisticRow());
      this.selectStatisticCell(Math.min(draft.selectedRow, draft.rows.length - 1), draft.selectedColumn);
      this.resetStatisticAnalysis(draft);
    }

    moveStatisticCell(key, extend = false) {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      const columns = visibleStatisticColumns(draft);
      const columnIndex = columns.indexOf(draft.selectedColumn);
      if (key === "ArrowUp" || key === "ArrowDown") {
        this.selectStatisticCell(draft.selectedRow + (key === "ArrowUp" ? -1 : 1), draft.selectedColumn);
        return;
      }
      const next = draft.selectedRow * columns.length + columnIndex + (key === "ArrowLeft" ? -1 : 1);
      const row = Math.floor(next / columns.length);
      if (extend && row === draft.rows.length && row < statisticRowLimits[columns.length - 1]) {
        draft.rows.push(statisticRow());
      }
      if (next >= 0) this.selectStatisticCell(row, columns[next % columns.length]);
    }

    showStatistics(view) {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      if (view === "data") {
        this.selectStatisticCell(draft.selectedRow, draft.selectedColumn);
        return;
      }
      if (!(view === "summary" || view === "regression" && draft.paired)) return;
      const context = evaluatorFor(this);
      try {
        draft.data ??= readStatisticData(draft, context, this.cursor);
        if (view === "summary") draft.metrics ??= summarizeStatistics(draft.data, draft.paired, this.cursor, context);
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        let row = issue.at?.row;
        while (row?.owner) row = row.owner.parent;
        const rowIndex = draft.rows.findIndex(cells => cells.some(cell => cell.row === row));
        if (rowIndex >= 0) {
          this.selectStatisticCell(rowIndex, draft.rows[rowIndex].findIndex(cell => cell.row === row));
          this.cursor = issue.at;
        }
        this.issue = issue;
        return;
      }
      draft.view = view;
      if (view === "regression" && !draft.fit && !draft.fitError) this.fitStatistics();
      this.focusStatisticInput();
    }

    fitStatistics() {
      if (!this.canUse("statistics")) return;
      const draft = this.statisticDraft();
      draft.fit = draft.fitError = draft.fitCell = draft.forecast = null;
      const at = this.cursor;
      try {
        draft.fit = fitStatisticRegression(draft.data, draft.model, at, evaluatorFor(this));
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        const row = issue.at === at ? -1 : draft.rows.findIndex(cells => cells.some(cell => cell.row === issue.at?.row));
        draft.fitCell = row < 0 ? null : draft.rows[row].find(cell => cell.row === issue.at.row);
        draft.fitError = (row < 0 ? "" : "Zeile " + (row + 1) + ". ") + issue.message;
      }
    }

    configureStatisticModel(model) {
      if (!this.canUse("statistics") || !Object.hasOwn(regressionModels, model)) return;
      const draft = this.statisticDraft();
      if (!draft.paired || draft.model === model) return;
      draft.model = model;
      if (draft.view === "regression") this.fitStatistics();
      this.focusStatisticInput();
    }

    configureStatisticForecast(direction) {
      if (!this.canUse("statistics") || !["x", "y"].includes(direction)) return;
      const draft = this.statisticDraft();
      if (draft.view !== "regression" || !draft.fit) return;
      draft.direction = direction;
      draft.forecast = null;
      this.focusStatisticInput();
    }

    calculateStatisticInput() {
      if (!this.canUse("statistics") || !this.canEditStatistics()) return;
      const draft = this.statisticDraft();
      const cell = this.statisticInput();
      const context = evaluatorFor(this);
      try {
        if (draft.view === "regression") {
          const value = readStatisticCell(cell, draft.direction, context);
          draft.forecast = statisticForecast(draft.fit, value, draft.direction, this.cursor, context);
        } else {
          readStatisticCell(cell, statisticColumns[draft.selectedColumn], context);
          this.moveStatisticCell("ArrowRight", true);
        }
        this.issue = null;
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        this.issue = issue;
        this.cursor = issue.at ?? this.cursor;
      }
    }

    configureEquation(type, size = this.equationSize) {
      const { calculationMode } = this;
      if (!coefficientModes.has(calculationMode) || !this.canUse(calculationMode)) return;
      if (calculationMode === "ratio") {
        if (!Object.hasOwn(ratioForms, type) || size !== null) return;
      } else {
        if (!Object.hasOwn(equationTypes, type) || ![2, 3, 4].includes(size)) return;
        if (calculationMode === "inequality" && type !== "polynomial") return;
      }
      if (this.equationType === type && this.equationSize === size) return;
      const { root, cursor, result, issue } = this;
      this.equationDrafts.set(this.equationType + this.equationSize, { root, cursor, result, issue });
      this.equationType = type;
      this.equationSize = size;
      const draft = this.equationDrafts.get(type + size);
      if (draft) Object.assign(this, draft);
      else this.clear();
    }

    configureDistribution(variant, list = false) {
      if (!this.canUse("distribution") || !Object.hasOwn(distributionVariants, variant)) return;
      const previous = this.root.items[0];
      list = Boolean(list && distributionVariants[variant].discrete);
      if (previous.variant === variant && previous.list === list) return;
      const { root, cursor, result, issue } = this;
      this.distributionDrafts.set(previous.variant + ":" + previous.list, { root, cursor, result, issue });
      this.distributionVariant = variant;
      this.distributionList = list;
      const draft = this.distributionDrafts.get(variant + ":" + list);
      if (draft) {
        Object.assign(this, draft);
        return;
      }

      this.clear();
      if (previous.variant === variant) {
        const node = this.root.items[0];
        const from = previous.list ? 0 : 1, to = list ? 0 : 1;
        for (let i = 0; i < distributionVariants[variant].parameters.length; i++) {
          const field = structuredClone(previous.fields[from + i]);
          field.owner = node;
          node.fields[to + i] = field;
        }
        this.setCursor(position(node.fields[0]));
      }
    }

    changeDistributionListRow(insert) {
      if (!this.canUse("distribution")) return;
      const node = this.root.items[0];
      if (!node.list) return;
      const parameters = distributionVariants[node.variant].parameters.length;
      const index = node.fields.indexOf(fieldInGrid(this.cursor.row, node));
      if (insert) {
        if (node.fields.length - parameters >= distributionListLimit) {
          this.issue = new FormulaError("Die Liste enthält höchstens " + distributionListLimit + " Zählwerte", this.cursor);
          return;
        }
        const target = index < parameters ? node.fields.length : index + 1;
        const row = newRow(node);
        node.fields.splice(target, 0, row);
        this.setCursor(position(row));
      } else if (index >= parameters) {
        node.fields.splice(index, 1);
        if (node.fields.length === parameters) node.fields.push(newRow(node));
        this.setCursor(position(node.fields[Math.min(index, node.fields.length - 1)]));
      }
    }

    setDistributionInfinity(sign) {
      if (!this.canUse("distribution")) return;
      const node = this.root.items[0];
      const row = fieldInGrid(this.cursor.row, node);
      const field = distributionField(node, node.fields.indexOf(row));
      if (field !== "lower" && field !== "upper") return;
      row.items = [{ kind: "value", value: { distributionInfinity: sign } }];
      this.setCursor(position(row, 1));
    }

    configureValueTable(paired) {
      if (!this.canUse("table")) return;
      const node = this.root.items[0];
      if (node.paired === paired) return;
      const row = fieldInGrid(this.cursor.row, node);
      node.paired = paired;
      if (paired) node.fields.splice(1, 0, node.second);
      else node.fields.splice(1, 1);
      this.setCursor(!paired && row === node.second ? position(node.fields[0]) : this.cursor);
    }

    editValueTable() {
      if (!this.canUse("table") || !this.result?.valueTable) return;
      const first = this.root.items[0].fields[0];
      this.setCursor(position(first, first.items.length));
    }

    appendComparison(operator) {
      if (!this.canUse("compare:" + operator)) return;
      const node = this.root.items[0];
      const index = node.fields.indexOf(fieldInGrid(this.cursor.row, node));
      node.operators[index] = operator;
      if (!node.fields[index + 1]) node.fields.push(newRow(node));
      this.setCursor(position(node.fields[index + 1]));
    }

    useRightTerm() {
      if (!this.canUse("check") || !this.result?.check) return;
      const right = this.root.items[0].fields.at(-1);
      this.clear();
      const node = this.root.items[0];
      right.owner = node;
      node.fields[0] = right;
      this.setCursor(position(right, right.items.length));
    }

    selectSpreadsheetCell(index) {
      if (!this.canUse("spreadsheet") || !Number.isInteger(index) || index < 0 || index >= spreadsheetSize) return;
      this.commitSpreadsheetCell();
      const sheet = this.spreadsheet;
      sheet.selected = index;
      this.root = structuredClone(sheet.cells.get(index) ?? newRow(null));
      this.setCursor(position(this.root, this.root.items.length));
    }

    commitSpreadsheetCell() {
      if (!this.canUse("spreadsheet") || !this.spreadsheet.editing) return;
      const sheet = this.spreadsheet;
      sheet.editing = false;
      sheet.setCells(new Map([[sheet.selected, this.root]]));
    }

    beginSpreadsheetEdit(keepInput) {
      this.spreadsheet.editing = true;
      if (!keepInput) this.clear();
    }

    pressSpreadsheet(key) {
      const sheet = this.spreadsheet;
      const selected = sheet.selected;
      const column = selected % spreadsheetWidth;
      const row = Math.floor(selected / spreadsheetWidth);
      if (key === "=") {
        this.selectSpreadsheetCell(row === spreadsheetHeight - 1 ? selected : selected + spreadsheetWidth);
        return true;
      }
      if (!sheet.editing && key.startsWith("Arrow")) {
        const x = Math.max(0, Math.min(spreadsheetWidth - 1, column + Number(key === "ArrowRight") - Number(key === "ArrowLeft")));
        const y = Math.max(0, Math.min(spreadsheetHeight - 1, row + Number(key === "ArrowDown") - Number(key === "ArrowUp")));
        this.selectSpreadsheetCell(y * spreadsheetWidth + x);
        return true;
      }
      if (key === "clear" && !sheet.editing) {
        sheet.setCells(new Map([[selected, null]]));
        this.selectSpreadsheetCell(selected);
        return true;
      }
      if (!sheet.editing) this.beginSpreadsheetEdit(key === "delete");
      if (key === "clear" || key.startsWith("Arrow")) return false;

      const previous = this.cursor.row.items[this.cursor.offset - 1];
      const reference = previous?.kind === "sheetReference" || previous?.kind === "sheetRange";
      const owner = this.cursor.row.owner;
      if (key === ")" && owner?.kind === "call" && owner.command.startsWith("sheet-")) {
        this.setCursor(position(owner.parent, owner.parent.items.indexOf(owner) + 1));
        return true;
      }
      if (previous?.kind === "sheetReference") {
        const name = previous.start;
        if (key === "(" && Object.hasOwn(sheetFunctionNames, name)) {
          this.backspace();
          this.insertTemplate("call", functions.get("sheet-" + sheetFunctionNames[name]));
          this.issue = null;
          return true;
        }
        if (/^[A-Z]$/.test(key) && Object.keys(sheetFunctionNames).some(command => command.startsWith(name + key))) {
          previous.start += key;
          this.issue = null;
          return true;
        }
      }
      if (key === ":") {
        if (previous?.kind === "sheetReference") {
          previous.kind = "sheetRange";
          previous.end = "";
          this.issue = null;
        } else this.issue = new FormulaError("Gib zuerst den Anfang des Zellbereichs ein", this.cursor);
        return true;
      }
      if (reference) {
        const part = previous.kind === "sheetRange" ? "end" : "start";
        const text = previous[part];
        if (key === "delete") {
          if (text) previous[part] = text.slice(0, -1);
          else if (part === "end") {
            previous.kind = "sheetReference";
            delete previous.end;
          } else return false;
          if (!previous.start && previous.kind === "sheetReference") this.backspace();
          this.issue = null;
          return true;
        }
        if ((isDigit(key) || sheetReferenceKey.test(key)) && /^\$?[A-Z]?\$?\d{0,6}$/.test(text + key)) {
          previous[part] += key;
          this.issue = null;
          return true;
        }
      }
      if (sheetReferenceKey.test(key)) {
        this.insert({ kind: "sheetReference", start: key });
        this.issue = null;
        return true;
      }
      return false;
    }

    press(key) {
      if (this.result?.valueTable && key !== "clear") {
        if (key === "=") this.editValueTable();
        return;
      }
      const statistics = this.calculationMode === "statistics";
      if (statistics && !this.canEditStatistics()) return;
      if (!this.canUse(key)) {
        const message = this.profile === "grundlagen" ? "Für dieses Aufgabenprofil nicht freigegeben" : "In diesem Modus nicht freigegeben";
        this.issue = new FormulaError(message, this.cursor);
        return;
      }
      if (this.spreadsheet && this.pressSpreadsheet(key)) return;
      if (this.calculationMode === "base" && isBaseDigitKey(key)) {
        this.insertBaseDigit(key);
        return;
      }
      if (key.startsWith("compare:")) {
        this.appendComparison(key.slice("compare:".length));
        return;
      }
      if (Object.hasOwn(inequalityComparisons, key)) {
        const node = this.root.items[0];
        if (node.comparison !== key) {
          node.comparison = key;
          if (this.result) this.calculate();
        }
        return;
      }
      if (key === "matrix") key = "fn:" + matrixCommand(this.matrixRows, this.matrixColumns);
      const command = key.startsWith("fn:") ? functions.get(key.slice(3)) : null;
      if (key === "clear") {
        this.clear();
        return;
      }
      if (key === "=") {
        if (statistics) {
          this.calculateStatisticInput();
        } else if (coefficientModes.has(this.calculationMode) || ["distribution", "table"].includes(this.calculationMode)) {
          if (!this.result) this.nextStructuredField(true);
        } else {
          this.calculate();
        }
        return;
      }
      if (key.startsWith("Arrow")) {
        const previous = this.cursor;
        this.move(key);
        if (statistics && this.statisticDraft().view === "data" && this.cursor === previous) this.moveStatisticCell(key);
        return;
      }
      if (key === "nextField") {
        if (statistics && this.statisticDraft().view === "data") this.moveStatisticCell("ArrowRight");
        else this.nextStructuredField();
        return;
      }

      if (statistics) this.invalidateStatistics();
      if (this.result?.equation || this.result?.check || this.result?.distribution) this.result = null;
      if (this.calculationMode === "distribution" && key !== "delete" && this.cursor.row.items[0]?.value?.distributionInfinity) {
        this.cursor.row.items = [];
        this.cursor = position(this.cursor.row);
      }
      if (this.result) {
        if (isOperator(key) || key === "power" || key === "fraction" || command?.capture) {
          const value = this.result;
          this.clear();
          this.insert({ kind: "value", value });
        } else if (key === "delete" || key === ")" || key === "]") {
          this.result = null;
        } else {
          this.clear();
        }
      }
      this.issue = null;

      if (key === "delete") this.backspace();
      else if (key === ")" || key === "]") this.closeGroup(key);
      else if (key === "(" || key === "[") this.insertTemplate("group", null, key);
      else if (key === "period") this.insertPeriod();
      else if (command) this.insertTemplate("call", command);
      else if (["fraction", "power", "root", "indexedRoot"].includes(key)) this.insertTemplate(key);
      else if (isNumberPart(key)) this.insertNumber(key);
      else if (isOperator(key)) this.insertOperator(key);
    }

    insert(item) {
      const { row, offset } = this.cursor;
      row.items.splice(offset, 0, item);
      this.cursor = position(row, offset + 1);
    }

    digitRadix() {
      if (this.result) return this.radix;
      const { row, offset } = this.cursor;
      if (isBaseDigit(row.items[offset - 1])) return row.items[offset - 1].radix;
      if (isBaseDigit(row.items[offset])) return row.items[offset].radix;
      return this.radix;
    }

    insertBaseDigit(digit) {
      const radix = this.digitRadix();
      if (Number.parseInt(digit, 16) >= radix) {
        this.issue = invalidDigit(digit, radix, this.cursor);
        return;
      }
      if (this.result) this.clear();
      this.issue = null;
      this.insert({ kind: "baseDigit", digit, radix });
    }

    precedingNumberStart(row, offset) {
      while (offset > 0 && isNumberPart(row.items[offset - 1])) offset--;
      return offset;
    }

    insertPeriod() {
      const { row, offset } = this.cursor;
      if (periodicCommands.has(row.owner?.command)) {
        const period = row.owner.fields.at(-1);
        if (row !== period) this.setCursor(position(period, period.items.length));
        return;
      }

      const start = this.precedingNumberStart(row, offset);
      let end = offset;
      while (isNumberPart(row.items[end])) end++;
      const number = row.items.slice(start, end);
      const separator = number.indexOf(".");
      const periodStart = offset - start;
      if (periodStart < number.length && (separator === -1 || periodStart <= separator)) {
        this.issue = new FormulaError("Setze den Cursor hinter das Dezimalkomma", this.cursor);
        return;
      }

      const whole = separator === -1 ? number : number.slice(0, separator);
      const prefix = separator === -1 ? [] : number.slice(separator + 1, periodStart);
      const recurring = number.slice(periodStart);

      row.items.splice(start, end - start);
      this.cursor = position(row, start);
      this.insertTemplate("call", functions.get(prefix.length ? "periodicMixed" : "periodic"));
      const [integer, second, third] = this.cursor.row.owner.fields;
      integer.items = whole.length ? whole : ["0"];
      if (third) second.items = prefix;
      const period = third ?? second;
      period.items = recurring;
      this.setCursor(position(period));
    }

    insertNumber(key) {
      const { row, offset } = this.cursor;
      if (periodicCommands.has(row.owner?.command) && isDigit(key)) {
        this.insert(key);
        return;
      }
      const start = this.precedingNumberStart(row, offset);
      let end = offset;
      while (isNumberPart(row.items[end])) end++;

      if (key === ".") {
        if (row.items.slice(start, end).includes(".")) return;
        if (start === offset) this.insert("0");
      } else if (end === offset && offset === start + 1 && row.items[start] === "0") {
        row.items[start] = key;
        return;
      }
      this.insert(key);
    }

    insertOperator(key) {
      const { row, offset } = this.cursor;
      const previous = row.items[offset - 1];
      if (key !== "-" && isOperator(previous)) {
        const before = row.items[offset - 2];
        if (previous === "-" && (offset === 1 || isOperator(before))) {
          if (offset > 1) {
            row.items.splice(offset - 2, 2, key);
            this.cursor = position(row, offset - 1);
          }
        } else {
          row.items[offset - 1] = key;
        }
        return;
      }
      this.insert(key);
    }

    insertTemplate(kind, command, opening = "(") {
      const { row, offset } = this.cursor;
      const template = { kind, parent: row, fields: [] };
      const pair = kind === "fraction" || kind === "power" || kind === "indexedRoot";
      const fieldCount = command ? command.slots.length : pair ? 2 : 1;
      template.fields = Array.from({ length: fieldCount }, () => newRow(template));
      if (kind === "group") {
        template.opening = opening;
        template.closed = false;
      }
      if (command) template.command = command.id;
      if (fieldCount === 0) {
        this.insert(template);
        return;
      }

      let start = offset;
      const [first, second] = template.fields;
      if (kind === "fraction" || kind === "power" || command?.capture) {
        const preceding = row.items[offset - 1];
        if (isBaseDigit(preceding)) {
          while (isBaseDigit(row.items[start - 1]) && row.items[start - 1].radix === preceding.radix) start--;
        } else if (isNode(preceding)) start--;
        else start = this.precedingNumberStart(row, offset);
      }

      first.items = row.items.splice(start, offset - start, template);
      for (const child of first.items) {
        if (isNode(child) && child.fields) child.parent = first;
      }
      if (command?.capture && first.items.length && !second) this.cursor = position(row, start + 1);
      else this.cursor = position(first.items.length && second ? second : first);
    }

    closeGroup(closing) {
      let { row, offset } = this.cursor;
      const adjacent = row.items[offset - 1];
      let group = isGroup(adjacent) && !adjacent.closed ? adjacent : null;
      while (!group && row.owner) {
        const owner = row.owner;
        if (isGroup(owner) && !owner.closed) group = owner;
        row = owner.parent;
      }

      if (!group) {
        this.issue = new FormulaError("Keine offene Klammer", this.cursor);
        return;
      }
      const expected = group.opening === "[" ? "]" : ")";
      if (closing !== expected) {
        this.issue = new FormulaError("Schließe diese Klammer mit " + expected, this.cursor);
        return;
      }
      group.closed = true;
      this.cursor = position(group.parent, group.parent.items.indexOf(group) + 1);
    }

    backspace() {
      const { row, offset } = this.cursor;
      if (offset > 0) {
        row.items.splice(offset - 1, 1);
        this.cursor = position(row, offset - 1);
        return;
      }
      const owner = row.owner;
      if (!owner) return;

      if (owner.kind === "vectorLiteral" && row.items.length === 0 && owner.fields.indexOf(row) > 0) {
        const index = owner.fields.indexOf(row);
        owner.fields.splice(index, 1);
        if (owner.fields.length === 1) owner.kind = "group";
        const previous = owner.fields[index - 1];
        this.setCursor(position(previous, previous.items.length));
        return;
      }

      if (owner.kind === "comparison" && row.items.length === 0) {
        const index = owner.fields.indexOf(row);
        if (index > 0) {
          owner.fields.splice(index, 1);
          owner.operators.splice(index - 1, 1);
          const previous = owner.fields[index - 1];
          this.setCursor(position(previous, previous.items.length));
        }
      } else if (!["equation", "comparison", "distribution", "valueTable"].includes(owner.kind) && owner.fields.every(field => field.items.length === 0)) {
        const index = owner.parent.items.indexOf(owner);
        owner.parent.items.splice(index, 1);
        this.cursor = position(owner.parent, index);
      } else {
        this.move("ArrowLeft");
      }
    }

    setCursor(at) {
      this.cursor = at;
      this.result = null;
      this.issue = null;
    }

    move(key) {
      if (key === "ArrowUp" || key === "ArrowDown") {
        this.moveVertical(key === "ArrowUp");
        return;
      }

      const positions = [];
      const visit = row => {
        positions.push(position(row));
        row.items.forEach((item, index) => {
          item?.fields?.forEach(visit);
          positions.push(position(row, index + 1));
        });
      };
      if (gridModes.has(this.calculationMode)) this.root.items[0].fields.forEach(visit);
      else visit(this.root);
      const current = positions.findIndex(at => at.row === this.cursor.row && at.offset === this.cursor.offset);
      const next = positions[current + (key === "ArrowLeft" ? -1 : 1)];
      if (next) this.setCursor(next);
    }

    moveVertical(up) {
      let { row, offset } = this.cursor;
      while (row.owner) {
        const owner = row.owner;
        const command = owner.kind === "call" ? functions.get(owner.command) : null;
        const stride = owner.kind === "equation" ? owner.columns :
          ["comparison", "distribution", "valueTable", "vectorLiteral"].includes(owner.kind) || command?.componentFields ? 1 : command?.matrixColumns ?? 0;
        if (stride) {
          const target = owner.fields[owner.fields.indexOf(row) + (up ? -stride : stride)];
          if (target) {
            this.setCursor(position(target, Math.min(offset, target.items.length)));
            return;
          }
        } else if (owner.fields.length === 2) {
          const [first, second] = owner.fields;
          const upper = owner.kind === "power" ? second : first;
          const lower = owner.kind === "power" ? first : second;
          const target = up && row === lower ? upper : !up && row === upper ? lower : null;
          if (target) {
            this.setCursor(position(target, Math.min(offset, target.items.length)));
            return;
          }
        }
        offset = owner.parent.items.indexOf(owner);
        row = owner.parent;
      }
    }

    nextStructuredField(calculateAtEnd = false) {
      let { row } = this.cursor;
      while (row.owner) {
        const owner = row.owner;
        if (["equation", "comparison", "distribution", "valueTable"].includes(owner.kind)) {
          const field = owner.fields[owner.fields.indexOf(row) + 1];
          if (field) this.setCursor(position(field));
          else if (calculateAtEnd) this.calculate();
          return;
        }
        if (isGroup(owner) && owner.opening === "[" && acceptsVectors(this.profile, this.calculationMode)) {
          const index = owner.fields.indexOf(row);
          const following = owner.fields[index + 1];
          if (following) {
            this.setCursor(position(following));
          } else if (owner.fields.length < 3) {
            owner.kind = "vectorLiteral";
            const component = newRow(owner);
            owner.fields.push(component);
            this.setCursor(position(component));
          } else {
            this.issue = new FormulaError("Ein Vektor kann höchstens drei Komponenten haben", this.cursor);
          }
          return;
        }
        const command = owner.kind === "call" ? functions.get(owner.command) : null;
        const formulaField = ["real", "algebra"].includes(this.calculationMode) && !isGroup(owner);
        if (formulaField || command && (command.componentFields || command.matrixColumns || owner.command === "vectorAngle")) {
          const field = owner.fields[owner.fields.indexOf(row) + 1];
          this.setCursor(field ? position(field) : position(owner.parent, owner.parent.items.indexOf(owner) + 1));
          return;
        }
        row = owner.parent;
      }
    }

    storeVector(name) {
      if (!vectorSlots.includes(name) || !this.canUse("fn:vct:" + name)) return;
      if (!this.result) this.calculate();
      if (!this.result) return;
      requireVector(this.result, this.cursor);
      this.vectorMemory.set(name, this.result);
      this.issue = null;
    }

    insertStoredVector(name) {
      if (!vectorSlots.includes(name) || !this.canUse("fn:vct:" + name)) return;
      const value = this.vectorMemory.get(name);
      if (!value) throw new FormulaError(name + " enthält noch keinen Vektor", this.cursor);
      this.insertStoredCells("vector" + value.vector.length, value.vector);
    }

    storeMatrix(name) {
      if (!matrixSlots.includes(name) || !this.canUse("fn:mat:" + name)) return;
      if (!this.result) this.calculate();
      if (!this.result) return;
      requireMatrix(this.result, this.cursor);
      this.matrixMemory.set(name, this.result);
      this.issue = null;
    }

    insertStoredMatrix(name) {
      if (!matrixSlots.includes(name) || !this.canUse("fn:mat:" + name)) return;
      const value = this.matrixMemory.get(name);
      if (!value) throw new FormulaError(name + " enthält noch keine Matrix", this.cursor);
      const cells = value.matrix;
      this.insertStoredCells(matrixCommand(cells.length, cells[0].length), cells.flat());
    }

    insertStoredCells(command, values) {
      if (this.result) this.clear();
      this.issue = null;
      this.insertTemplate("call", functions.get(command));
      const first = this.cursor.row;
      first.owner.fields.forEach((field, index) => field.items.push({ kind: "value", value: values[index] }));
      this.cursor = position(first, first.items.length);
    }

    calculate() {
      this.issue = null;
      try {
        const context = evaluatorFor(this);
        if (acceptsVectors(this.profile, this.calculationMode)) context.vectorProducts = new WeakMap();
        this.result = evaluateRow(this.root, context);
        // Keep the entered operator editable while displaying the evaluated operation.
        this.vectorProducts = context.vectorProducts;
        const result = this.resultTex();
        if (this.result.matrix) this.matrixAns = this.result;
        else if (this.result.vector) this.vectorAns = this.result;
        else if (this.result.distribution) {
          const { value } = this.result.distribution;
          if (value && !value.distributionInfinity) this.ans = value;
        } else if (!this.result.equation && !this.result.check && !this.result.valueTable) this.ans = this.result.primary ?? this.result;
        if (this.result.coordinates) {
          const [first, second] = this.result.items;
          this.values.set("x", first[1]);
          this.values.set("y", second[1]);
        }
        const input = this.render().tex;
        this.lastResult = this.result;
        const term = this.result.distribution
          ? "\\begin{gathered}\\text{" + distributionVariants[this.result.distribution.variant].label + "}\\\\" + input + "\\end{gathered}"
          : input;
        if (this.profile === "wissenschaftlich" && (this.history[0]?.term !== term || this.history[0].result !== result)) {
          this.history.unshift({ root: structuredClone(this.root), term, result });
          if (this.history.length > 20) this.history.pop();
        }
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        this.result = null;
        this.issue = issue;
        this.cursor = issue.at ?? this.cursor;
      }
    }

    recall(index) {
      const item = this.history[index];
      if (!item) return;
      if (coefficientModes.has(this.calculationMode)) {
        const { type, size } = item.root.items[0];
        this.configureEquation(type, size);
      } else if (this.calculationMode === "distribution") {
        const { variant, list } = item.root.items[0];
        this.configureDistribution(variant, list);
      }
      this.root = structuredClone(item.root);
      this.setCursor(gridModes.has(this.calculationMode)
        ? position(this.root.items[0].fields[0]) : position(this.root, this.root.items.length));
    }

    readVariable(name) {
      return this.values.get(name) ?? fraction(0n);
    }

    storeVariable(name, operation) {
      if (!this.canUse("fn:var:" + name)) return;
      if (!this.result) this.calculate();
      if (!this.result) return;
      const at = this.cursor;
      const value = scalarValue(this.result, at, this);
      if (value.vector) throw new FormulaError("Vektoren werden in VctA bis VctD gespeichert", at);
      if (value.matrix) throw new FormulaError("Matrizen werden in MatA bis MatD gespeichert", at);
      if (value.equation || value.check || value.valueTable) throw new FormulaError("Wähle einen einzelnen Term zum Speichern", at);
      const previous = this.readVariable(name);
      this.values.set(name, operation ? applyOperator(operation, previous, value, at, this) : value);
    }

    assignVariables(inputs) {
      if (!this.canUse("fn:var:x")) return false;
      const values = new Map(this.values);
      for (const [name, raw] of inputs) {
        const text = raw.trim().replaceAll(",", ".").replaceAll("−", "-");
        if (!text || !scientificVariables.includes(name)) continue;
        const pieces = text.split(/[/:]/);
        const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d{1,3})?$/i;
        if (pieces.length > 2 || !pieces.every(piece => decimal.test(piece.trim()))) {
          this.issue = new FormulaError("Ungültiger Wert für " + name, this.cursor);
          return false;
        }
        const parsed = pieces.map(piece => {
          const normalized = piece.trim().toLowerCase().replace(/^\+/, "");
          const withZero = normalized.replace(/^(-?)\./, (match, sign) => sign + "0.");
          return decimalFraction(withZero);
        });
        if (parsed.length === 2 && isZero(parsed[1])) {
          this.issue = new FormulaError("Division durch 0 im Wert für " + name, this.cursor);
          return false;
        }
        values.set(name, parsed.length === 2 ? applyOperator("/", ...parsed, this.cursor, this) : parsed[0]);
      }
      this.values = values;
      this.issue = null;
      this.result = null;
      return true;
    }

    resultTex() {
      if (!this.result) return "";
      if (this.result.equation) return equationResultTex(this.result.equation, this);
      if (this.result.check) return comparisonResultTex(this.result.check);
      if (this.result.distribution) return distributionResultTex(this.result.distribution, this);
      if (this.result.valueTable) {
        const count = this.result.valueTable.rows.length;
        return "\\text{" + count + (count === 1 ? " Zeile}" : " Zeilen}");
      }
      if (this.result.factors) return this.result.factors;
      if (this.result.items) {
        return this.result.items.map(([label, value]) => {
          const { tex, rounded } = formatValue(value, this, this.cursor);
          return label + (rounded ? "\\approx " : "=") + tex;
        }).join("\\quad ");
      }
      const { tex, rounded } = formatValue(this.result, this, this.cursor);
      return (rounded ? "\\approx " : "") + tex;
    }

    render(anchors = false, root = this.root) {
      const points = [];
      const linear = this.mode === "linear";
      const anchor = (row, offset, placeholder = "") => {
        if (!anchors) return placeholder;
        points.push(position(row, offset));
        const color = points.length.toString(16).padStart(6, "0");
        const paint = tex => "\\textcolor{#" + color + "}{" + tex + "}";
        return paint("\\kern0pt") + (placeholder ? paint(placeholder) : "");
      };
      const rowTex = (row, empty = "\\Box") => {
        if (!row.items.length) return anchor(row, 0, empty);
        const vectorProducts = this.result ? this.vectorProducts?.get(row) : undefined;
        let tex = anchor(row, 0);
        for (let index = 0; index < row.items.length;) {
          const item = row.items[index];
          if (isBaseDigit(item)) {
            const end = baseDigitEnd(row.items, index);
            const digits = row.items.slice(index, end).map(({ digit }, offset) => {
              const next = index + offset + 1;
              return digit + (next < end ? anchor(row, next) : "");
            }).join("");
            tex += baseNumberTex(digits, item.radix) + anchor(row, end);
            index = end;
          } else {
            tex += itemTex(vectorProducts?.has(index) ? "dot" : item) + anchor(row, ++index);
          }
        }
        return tex;
      };
      const enclosed = (row, tex) => isSimple(row) ? tex : parentheses(tex);
      const itemTex = item => {
        if (!isNode(item)) return texSymbols[item] ?? item;
        if (item.kind === "value") {
          const tex = formatValue(item.value, this, this.cursor).tex;
          const linearFraction = linear && isExact(item.value) && item.value.denominator !== 1n && this.resultMode === "fraction";
          return item.value.complex || linearFraction ? parentheses(tex) : tex;
        }

        if (item.kind === "vectorLiteral") {
          const parts = item.fields.map(row => rowTex(row));
          return item.closed ? vectorTex(parts, linear) : "\\left[" + parts.join(";\\,") + "\\right.";
        }
        if (item.kind === "equation") return equationTex(item, item.fields.map(row => rowTex(row)));
        if (item.kind === "distribution") return distributionTex(item, item.fields.map(row => rowTex(row)));
        if (item.kind === "valueTable") return valueTableTex(item, item.fields.map(row => rowTex(row)));
        if (item.kind === "sheetReference") return sheetAddressTex(item.start);
        if (item.kind === "sheetRange") return sheetAddressTex(item.start) + "\\mathbin{:}" + sheetAddressTex(item.end);
        if (item.kind === "comparison") {
          return item.fields.map((row, i) =>
            (i ? " " + comparisonOperators[item.operators[i - 1]].tex + " " : "") + rowTex(row)).join("");
        }
        if (item.kind === "call") {
          const command = functions.get(item.command);
          const parts = item.fields.map(row => command.encloseSlots ? enclosed(row, rowTex(row)) : rowTex(row));
          return command.tex(parts, linear);
        }

        const [first, second] = item.fields;
        const a = rowTex(first);
        switch (item.kind) {
          case "group": {
            const opening = item.opening ?? "(";
            const closing = opening === "[" ? "]" : ")";
            return "\\left" + opening + a + "\\right" + (item.closed ? closing : ".");
          }
          case "fraction": {
            const b = rowTex(second);
            return linear ? parentheses(enclosed(first, a) + "\\mathbin{:}" + enclosed(second, b))
              : "\\frac{" + a + "}{" + b + "}";
          }
          case "power": {
            const base = enclosed(first, a);
            const exponent = rowTex(second);
            return linear ? base + "\\mathbin{\\text{\\textasciicircum}}" + enclosed(second, exponent)
              : "{" + base + "}^{" + exponent + "}";
          }
          case "indexedRoot": {
            const radicand = rowTex(second);
            return linear ? "\\operatorname{wurzel}" + parentheses(a + ";\\," + radicand)
              : "\\sqrt[" + a + "]{" + radicand + "}";
          }
          default:
            return linear ? "\\operatorname{wurzel}" + parentheses(a) : "\\sqrt{" + a + "}";
        }
      };
      if (gridModes.has(this.calculationMode)) return { tex: itemTex(this.root.items[0]), points };
      const empty = this.calculationMode === "base" ? baseNumberTex("0", this.radix) :
        this.calculationMode === "statistics" || this.spreadsheet ? "\\Box" : "0";
      return { tex: rowTex(root, empty), points };
    }
  }

  function renderMath(element, tex, fallback = tex) {
    const katex = document[katexKey];
    if (katex) {
      katex.render(tex, element, katexOptions);
    } else {
      element.textContent = fallback;
    }
  }

  const backspaceIcon = `
    <svg class="lia-calculator-backspace-icon" viewBox="0 0 24 20" fill="none"
      stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
      aria-hidden="true" focusable="false">
      <path d="M8.5 3.5h11.25a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H8.5L2 10Z"/>
      <path d="m12 7 6 6m0-6-6 6"/>
    </svg>
  `;
  const keys = [
    ["7"], ["8"], ["9"], ["delete", "", "Letztes Zeichen löschen"], ["clear", "Clear", "Clear (Alles löschen)"],
    ["4"], ["5"], ["6"], ["*", "·", "Multiplizieren"], ["/", ":", "Dividieren"],
    ["1"], ["2"], ["3"], ["+", "+", "Addieren"], ["-", "−", "Subtrahieren"],
    ["transfer", "", "Ergebnis ins Eingabefeld übernehmen"],
    ["0"], [".", ",", "Dezimalkomma"], ["fn:tenPower", "10^{\\Box}"],
    ["fn:ans", "\\mathrm{Ans}"], ["=", "↵", "Ergebnis berechnen"],
  ];
  const squareBracketKeys = [
    ["[", "[", "Eckige Klammer öffnen"], ["]", "]", "Eckige Klammer schließen"],
  ];
  const indexedRootKey = ["indexedRoot", "\\sqrt[\\Box]{\\Box}", "Wurzel mit Index einfügen"];
  const eulerKey = ["fn:euler", "\\mathrm{e}"];
  const logBaseKey = ["fn:logBase", "\\log_{\\Box}"];
  const nextFieldKey = ["nextField", "\\mathord{;}", "Semikolon oder nächstes Formelfeld"];

  // Formula rows are listed from the display down to the number pad.
  const formulaKeys = [
    ["fn:derivative", "\\frac{\\mathrm{d}}{\\mathrm{d}x}"], ["fn:sum", "\\sum"],
    ["fn:var:x", "x"], ["fn:pi", "\\pi"], ["period", "\\overline{\\Box}", "Periode eingeben"],
    ["fn:sin", "\\sin"], ["fn:cos", "\\cos"], ["fn:tan", "\\tan"], ["fn:log10", "\\log"], ["fn:ln", "\\ln"],
    ["fraction", "\\frac{\\Box}{\\Box}", "Bruch einfügen"], ["root", "\\sqrt{\\Box}", "Quadratwurzel einfügen"],
    ["power", "\\Box^{\\Box}", "Potenz einfügen"], ["(", "(", "Klammer öffnen"], [")", ")", "Klammer schließen"],
  ];
  const complexFormulaKeys = [
    ["fraction", "\\frac{\\Box}{\\Box}", "Bruch einfügen"],
    ["root", "\\sqrt{\\Box}", "Quadratwurzel einfügen"],
    indexedRootKey,
    ["power", "\\Box^{\\Box}", "Potenz einfügen"],
    ["fn:polarComplex", "\\Box\\angle\\Box"],
    ["fn:realPart", "\\operatorname{Re}"], ["fn:imaginaryPart", "\\operatorname{Im}"],
    ["fn:complexAbs", "\\left|\\Box\\right|"], ["fn:complexArg", "\\arg"], ["fn:conjugate", "\\overline{\\Box}"],
    ["(", "(", "Klammer öffnen"], [")", ")", "Klammer schließen"],
    ["fn:i", "i"], ["fn:pi", "\\pi"], eulerKey,
  ];
  const baseFormulaKeys = [
    ["AND"], ["OR"], ["XOR"], ["XNOR"], ["fn:baseNot", "\\mathrm{NOT}"],
    ["A", "\\mathrm{A}"], ["B", "\\mathrm{B}"], ["C", "\\mathrm{C}"],
    ["(", "(", "Klammer öffnen"], [")", ")", "Klammer schließen"],
    ["D", "\\mathrm{D}"], ["E", "\\mathrm{E}"], ["F", "\\mathrm{F}"], ["fn:baseNeg", "\\mathrm{Neg}"],
  ];
  const vectorKeys = [
    ...[2, 3].map(size => [
      "fn:vector" + size,
      "\\left(\\begin{smallmatrix}" + Array(size).fill("\\Box").join("\\\\") + "\\end{smallmatrix}\\right)",
    ]),
    ["dot", "\\circ", "Skalarprodukt"],
    ["cross", "\\times", "Kreuzprodukt"], ["fn:vectorAbs", "\\lVert\\Box\\rVert"], ["fn:vectorAngle", "\\angle"],
  ];
  const vectorFormulaKeys = [
    ...vectorKeys,
    ["fraction", "\\frac{\\Box}{\\Box}", "Bruch einfügen"], ["root", "\\sqrt{\\Box}", "Quadratwurzel einfügen"],
    ["fn:vectorUnit", "\\widehat{\\Box}"], ["(", "(", "Klammer öffnen"], [")", ")", "Klammer schließen"],
    ...[...vectorSlots, "VctAns"].map(name => ["fn:vct:" + name, "\\mathrm{" + name + "}"]),
  ];
  const matrixFormulaKeys = [
    ["matrix", "\\left(\\begin{smallmatrix}\\Box&\\Box\\\\\\Box&\\Box\\end{smallmatrix}\\right)", "Matrix einfügen"],
    ["fn:matrixDet", "\\det"], ["fn:matrixInv", "\\Box^{-1}"], ["fn:matrixTranspose", "\\Box^{\\mathsf{T}}"],
    ["power", "\\Box^{\\Box}", "Potenz einfügen"],
    ["fraction", "\\frac{\\Box}{\\Box}", "Bruch einfügen"], ["root", "\\sqrt{\\Box}", "Quadratwurzel einfügen"],
    ["fn:matrixIdentity", "\\mathrm{I}"], ["(", "(", "Klammer öffnen"], [")", ")", "Klammer schließen"],
    ...[...matrixSlots, "MatAns"].map(name => ["fn:mat:" + name, "\\mathrm{" + name + "}"]),
  ];
  const algebraFormulaKeys = [
    "fn:vector2", "fn:vector3", "matrix", "fn:vct:VctAns", "fn:mat:MatAns",
    "dot", "cross", "fn:vectorAbs", "fn:vectorAngle", "fn:vectorUnit",
    "fn:matrixDet", "fn:matrixInv", "fn:matrixTranspose", "fn:matrixIdentity", "fn:matrixAbs",
    "fraction", "root", "power", "fn:pi", "fn:var:x",
    "(", ")", "[", "]", "nextField",
  ].map(key => {
    if (key === "fn:matrixAbs") return [key, "\\operatorname{Abs}"];
    return [...vectorFormulaKeys, ...matrixFormulaKeys, ...formulaKeys, ...squareBracketKeys, nextFieldKey].find(([name]) => name === key);
  });
  const equationFormulaKeys = [
    ...["fraction", "root", "indexedRoot", "power", "fn:logBase", "(", ")", "fn:pi", "fn:euler"]
      .map(key => [...formulaKeys, indexedRootKey, eulerKey, logBaseKey].find(([name]) => name === key)),
    ["fn:exp", "\\mathrm{e}^{\\Box}"],
  ];
  const spreadsheetFormulaKeys = [
    ...[...spreadsheetColumns].map(letter => [letter, "\\mathrm{" + letter + "}", "Spalte " + letter]),
    ["$", "\\$", "Absoluter Bezug"], [":", "\\mathbin{:}", "Zellbereich"],
    ["(", "(", "Klammer öffnen"], [")", ")", "Klammer schließen"],
    ["fraction", "\\frac{\\Box}{\\Box}", "Bruch einfügen"],
    ...Object.entries(sheetFunctionNames).map(([name, operation]) => {
      const command = functions.get("sheet-" + operation);
      return ["fn:" + command.id, "\\mathrm{" + name[0] + name.slice(1).toLowerCase() + "}", command.label];
    }),
    ...equationFormulaKeys.filter(([key]) => ["root", "indexedRoot", "power", "fn:pi", "fn:euler"].includes(key)),
  ];
  const formulaLayouts = { spreadsheet: spreadsheetFormulaKeys, real: formulaKeys, algebra: algebraFormulaKeys, complex: complexFormulaKeys, base: baseFormulaKeys, vector: vectorFormulaKeys,
    matrix: matrixFormulaKeys, equation: equationFormulaKeys, inequality: equationFormulaKeys, ratio: equationFormulaKeys,
    check: equationFormulaKeys, statistics: equationFormulaKeys, distribution: equationFormulaKeys,
    table: [...equationFormulaKeys, ["fn:var:x", "x", "Variable x"]] };
  const calculationModes = { real: "Berechnungen", algebra: "Vektor/Matrix", complex: "Komplexe Zahlen", base: "Basis-N", vector: "Vektoren",
    matrix: "Matrizen", equation: equationGroup, inequality: "Ungleichungen", ratio: "Verhältnisse", check: "Rechnungen prüfen", statistics: "Statistik", distribution: "Verteilungen", table: "Wertetabellen", spreadsheet: "Tabellenkalkulation" };
  const secondaryKeys = new Map([
    ["fn:sin", ["fn:asin", "\\arcsin"]],
    ["fn:cos", ["fn:acos", "\\arccos"]],
    ["fn:tan", ["fn:atan", "\\arctan"]],
    ["fn:log10", ["fn:tenPower", "10^{\\Box}"]],
    ["fn:ln", ["fn:exp", "\\mathrm{e}^{\\Box}"]],
    ["fn:polarComplex", ["fn:deg", "{}^\\circ"]],
  ]);
  const realSecondaryKeys = new Map([
    ["fn:derivative", ["fn:integral", "\\int_{\\Box}^{\\Box}"]],
    ["fn:sum", ["fn:product", "\\prod"]],
    ["fn:pi", eulerKey],
    ["period", ["fn:factorial", "x!"]],
    ["fraction", ["fn:reciprocal", "x^{-1}"]],
    ["root", indexedRootKey],
    ["power", logBaseKey],
    ["(", squareBracketKeys[0]],
    [")", squareBracketKeys[1]],
    [".", nextFieldKey],
  ]);
  const algebraSecondaryKeys = new Map([
    ["fn:matrixDet", ["fn:matrixRef", "\\mathrm{REF}"]],
    ["fn:matrixInv", ["fn:matrixRref", "\\mathrm{RREF}"]],
  ]);
  const hasShiftKey = mode => !["base", "vector", "matrix", "statistics", "spreadsheet"].includes(mode) && !gridModes.has(mode);

  function secondaryKey(key, mode, profile) {
    if (profile !== "wissenschaftlich" || !hasShiftKey(mode)) return undefined;
    const modeKeys = mode === "real" ? realSecondaryKeys : mode === "algebra" ? algebraSecondaryKeys : undefined;
    const alternate = modeKeys?.get(key) ?? secondaryKeys.get(key);
    return alternate && canUseKey(alternate[0], profile, mode) ? alternate : undefined;
  }

  function formulaKeyLayout(mode, profile) {
    const layout = formulaLayouts[mode];
    const keys = profile === "grundlagen" ? [...layout, ...squareBracketKeys] : layout;
    return keys.filter(([key]) => canUseKey(key, profile, mode));
  }

  function numberKeyLayout(mode, profile) {
    return keys.filter(([key]) => {
      if (key === "transfer") return mode === "real";
      return (mode !== "real" || key !== "fn:tenPower") && canUseKey(key, profile, mode);
    }).map(definition => {
      const [key] = definition;
      if (key === "=") {
        if (coefficientModes.has(mode) || mode === "distribution" || mode === "table") {
          return ["=", "↵", "Weiter oder berechnen"];
        }
        if (mode === "spreadsheet") return ["=", "↵", "Zelle übernehmen und weiter"];
        if (mode === "statistics") return ["=", "↵", "Zelle übernehmen oder schätzen"];
        if (mode === "check") return ["=", "↵", "Vergleich prüfen"];
      }
      if (key === "clear" && (mode === "spreadsheet" || mode === "statistics")) return ["clear", "Clear", "Zelle leeren"];
      if (key === "fn:ans" && mode === "check") return ["fn:var:x", "x", "Freie Variable x"];
      return definition;
    });
  }

  function functionKeyRoutes(mode, profile) {
    const layout = [...formulaKeyLayout(mode, profile), ...numberKeyLayout(mode, profile)];
    const routes = new Map(layout.map(([key, tex]) => [key, { key, tex }]));
    for (const [key] of layout) {
      const alternate = secondaryKey(key, mode, profile);
      if (!alternate) continue;
      const [command, tex] = alternate;
      if (!routes.has(command)) routes.set(command, { key, tex, shifted: true });
    }
    if (routes.has("period")) {
      for (const id of periodicCommands) routes.set("fn:" + id, routes.get("period"));
    }
    return routes;
  }

  const displaySettings = {
    angleUnit: ["Winkeleinheit", [["deg", "DEG", "Grad"], ["rad", "RAD", "Bogenmaß"], ["gon", "GON", "Gon"]]],
    notation: ["Zahlenformat", [["norm", "NORM", "Norm"], ["fix", "FIX", "Fix"], ["sci", "SCI", "Sci"], ["eng", "ENG", "Technisch"]]],
    digits: ["Stellenzahl"],
    mode: ["Termdarstellung", [["natural", "Natürlich"], ["linear", "Linear"]]],
    resultMode: ["Ergebnisdarstellung", [["fraction", "Bruch"], ["decimal", "Dezimal"], ["mixed", "Gemischt"], ["periodic", "Periodisch"]]],
    complexForm: ["Komplexdarstellung", [["cartesian", "Kartesisch"], ["polar", "Polar"]]],
    matrixRows: ["Zeilen", matrixSizes.map(size => [String(size), size + " Z.", size + (size === 1 ? " Zeile" : " Zeilen")])],
    matrixColumns: ["Spalten", matrixSizes.map(size => [String(size), size + " Sp.", size + (size === 1 ? " Spalte" : " Spalten")])],
  };
  const keyValues = new Set([...keys, ...Object.values(formulaLayouts).flat()].map(([value]) => value));
  const vectorKeyboardKeys = new Map([
    ["v", "fn:vector2"], ["V", "fn:vector3"], ["X", "cross"],
  ]);
  const matrixKeyboardKeys = new Map([["m", "matrix"]]);
  const baseKeyboardKeys = new Map([["&", "AND"], ["|", "OR"], ["^", "XOR"], ["~", "fn:baseNot"]]);
  const keyboardKeys = new Map([
    [",", "."], [":", "/"], ["·", "*"], ["^", "power"], ["Enter", "="],
    ["Backspace", "delete"], ["Delete", "clear"],
    ["!", "fn:factorial"], ["%", "fn:percent"], ["π", "fn:pi"], ["e", "fn:euler"],
    ["∘", "dot"], ["×", "cross"],
    ["i", "fn:i"], ["∠", "fn:polarComplex"], ["°", "fn:deg"],
    ...scientificVariables.map(name => [name, "fn:var:" + name]),
  ]);
  const arrowKeys = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]);

  const commandExamples = {
    periodic: ["0{,}\\overline{03}=\\frac1{33}", "1 bis 15 Ziffern je Feld, führende Nullen bleiben erhalten.", "Ein leeres Periodenfeld ist ungültig."],
    periodicMixed: ["0{,}1\\overline6=\\frac16", "1 bis 15 Ziffern je Feld. Bei fehlender Vorperiode die rein periodische Schablone verwenden.", "Vorperiode und Periode brauchen Ziffern."],
    mixedFraction: ["2\\,\\frac13=\\frac73", "Nichtnegative Ganzzahl und echter Bruch. Ein Minus steht vor dem gesamten Term.", "Der Nenner muss positiv und größer als der Zähler sein."],
    pi: ["\\pi\\approx3{,}141592654", "Die Kreiszahl bleibt in unterstützten Formen exakt."],
    euler: ["\\mathrm e\\approx2{,}718281828", "Die Eulersche Zahl kann symbolisch oder dezimal angezeigt werden."],
    exp: ["\\mathrm e^0=1", "Reeller Exponent, endliches Ergebnis.", "Zu große positive Exponenten überschreiten den Zahlenbereich."],
    tenPower: ["10^{-2}=\\frac1{100}", "Ganzzahlige Exponenten bleiben im Rechenbereich exakt."],
    reciprocal: ["4^{-1}=\\frac14", "Zahl ungleich 0. Die Taste übernimmt den vorangehenden Operanden oder das aktuelle Ergebnis.", "Der Kehrwert von 0 ist undefiniert."],
    ln: ["\\ln(1)=0", "Positives Argument.", "Null und negative Argumente sind undefiniert."],
    log10: ["\\log(100)=2", "Positives Argument.", "Null und negative Argumente sind undefiniert."],
    logBase: ["\\log_2(16)=4", "Positive Basis außer 1 und positives Argument.", "Basis 1 ist ungültig."],
    sin: ["\\sin(30^\\circ)=\\frac12", "Reeller Winkel, aktive oder ausdrücklich eingegebene Winkeleinheit."],
    cos: ["\\cos(60^\\circ)=\\frac12", "Reeller Winkel, aktive oder ausdrücklich eingegebene Winkeleinheit."],
    tan: ["\\tan(45^\\circ)=1", "Reeller Winkel.", "Bei 90° und ungeraden Vielfachen davon undefiniert."],
    asin: ["\\arcsin(\\tfrac12)=30^\\circ", "Argument zwischen −1 und 1. Ausgabe in der aktiven Winkeleinheit.", "2 liegt außerhalb des Definitionsbereichs."],
    acos: ["\\arccos(0)=90^\\circ", "Argument zwischen −1 und 1. Ausgabe in der aktiven Winkeleinheit.", "2 liegt außerhalb des Definitionsbereichs."],
    atan: ["\\arctan(1)=45^\\circ", "Reelles Argument. Ausgabe in der aktiven Winkeleinheit."],
    deg: ["\\sin(30^\\circ)=\\frac12", "Der eingegebene Winkelwert verwendet ausdrücklich Grad."],
    rad: ["\\sin(\\tfrac\\pi2\\,\\mathrm{rad})=1", "Der eingegebene Winkelwert verwendet ausdrücklich Bogenmaß."],
    gon: ["\\cos(100\\,\\mathrm{gon})=0", "Der eingegebene Winkelwert verwendet ausdrücklich Gon."],
    dms: ["12^\\circ30'=12{,}5^\\circ", "Grad mit Vorzeichen, Minuten und Sekunden je ab 0 und kleiner als 60.", "60 Minuten sind ungültig."],
    polar: ["\\operatorname{Pol}(3;4)\\Rightarrow r=5", "Reelle kartesische Koordinaten. Winkel in der aktiven Einheit."],
    cartesian: ["\\operatorname{Rec}(2;90^\\circ)\\Rightarrow (0;2)", "Nichtnegativer Radius und Winkel in der aktiven oder expliziten Einheit."],
    sinh: ["\\sinh(0)=0", "Reelles Argument, endliches Ergebnis."],
    cosh: ["\\cosh(0)=1", "Reelles Argument, endliches Ergebnis."],
    tanh: ["\\tanh(0)=0", "Reelles Argument."],
    asinh: ["\\operatorname{asinh}(0)=0", "Reelles Argument."],
    acosh: ["\\operatorname{acosh}(1)=0", "Argument mindestens 1.", "0 liegt außerhalb des Definitionsbereichs."],
    atanh: ["\\operatorname{atanh}(0)=0", "Argument strikt zwischen −1 und 1.", "1 und −1 sind undefiniert."],
    abs: ["|-3|=3", "Reelles Argument. Im Komplexmodus gibt es zusätzlich den komplexen Betrag."],
    percent: ["25\\%=\\frac14", "Reeller Wert wird durch 100 geteilt."],
    factorial: ["5!=120", "Ganze Zahl von 0 bis 1000.", "Negative und nichtganzzahlige Eingaben sind ungültig."],
    permutation: ["\\operatorname{nPr}(5;2)=20", "Ganze Zahlen, 0 ≤ r ≤ n ≤ 10000, r höchstens 2500.", "r größer als n ist ungültig."],
    combination: ["\\binom52=10", "Ganze Zahlen, 0 ≤ r ≤ n ≤ 10000.", "r größer als n ist ungültig."],
    gcd: ["\\operatorname{ggT}(28;35)=7", "Zwei ganze Zahlen.", "Ein nichtganzzahliges Argument ist ungültig."],
    lcm: ["\\operatorname{kgV}(9;15)=45", "Zwei ganze Zahlen. Bei einer Null ist das Ergebnis 0.", "Ein nichtganzzahliges Argument ist ungültig."],
    remainder: ["17=5\\cdot3+2", "Ganze Zahlen, Divisor ungleich 0. Der Rest ist nichtnegativ.", "Division durch 0 ist undefiniert."],
    primeFactors: ["60=2^2\\cdot3\\cdot5", "Positive ganze Zahl mit bis zu zehn Stellen.", "0 oder mehr als zehn Stellen sind ungültig."],
    trunc: ["\\operatorname{Int}(-3{,}5)=-3", "Reeller Wert. Schneidet die Nachkommastellen ab."],
    floor: ["\\lfloor-3{,}5\\rfloor=-4", "Reeller Wert. Rundet zur nächstkleineren Ganzzahl ab."],
    round: ["\\operatorname{Rund}(1{,}23456;4)=1{,}2346", "Reeller Wert und ganze Stellenzahl von −15 bis 15.", "16 Stellen liegen außerhalb des Rechenbereichs."],
    roundDisplay: ["\\operatorname{Rnd}(\\tfrac13)=0{,}33\\quad(\\mathrm{FIX}\\ 2)", "Rundet den Wert nach dem aktiven Zahlenformat. Das gerundete Ergebnis wird gespeichert."],
    random: ["0\\le u<1", "Erzeugt einen Zufallswert in Tausendsteln."],
    randomInt: ["\\operatorname{ZufallInt}(4;4)=4", "Ganze Grenzen einschließlich beider Enden, je höchstens zehn Stellen.", "Die Untergrenze darf nicht über der Obergrenze liegen."],
    sum: ["\\sum_{x=1}^{3}x=6", "Ganzzahlige Grenzen. Der Term wird für jeden Laufwert ausgewertet.", "Eine zu große Spanne überschreitet das Rechenbudget."],
    product: ["\\prod_{x=1}^{3}x=6", "Ganzzahlige Grenzen. Der Term wird für jeden Laufwert ausgewertet.", "Eine zu große Spanne überschreitet das Rechenbudget."],
    integral: ["\\int_0^1 x^2\\,\\mathrm dx\\approx0{,}333333", "Endliche Grenzen und numerisch auswertbarer Integrand.", "Eine Singularität oder ausbleibende Genauigkeit führt zu einer Meldung."],
    derivative: ["\\left.\\frac{\\mathrm d}{\\mathrm dx}x^2\\right|_{x=2}\\approx4", "Endliche Stelle und numerisch auswertbarer Term in einer Umgebung.", "Ein Definitionsfehler in der Umgebung wird angezeigt."],
    solve: ["x^2=2\\Rightarrow x\\approx1{,}414214", "Zwei Terme in x und ein reeller Startwert. Ausgabe mit Residuum.", "Ohne Konvergenz bleibt der Term zur Korrektur geöffnet."],
    ans: ["2+3=5\\quad\\operatorname{Ans}\\cdot2=10", "Verwendet den letzten skalaren Rechenwert des Modus."],
    i: ["i^2=-1", "Imaginäre Einheit im Komplexmodus."],
    polarComplex: ["2\\angle45^\\circ=\\sqrt2+i\\sqrt2", "Nichtnegativer Betrag und Winkel.", "Ein negativer Betrag ist ungültig."],
    realPart: ["\\operatorname{Re}(2+3i)=2", "Reelle oder komplexe Zahl."],
    imaginaryPart: ["\\operatorname{Im}(2+3i)=3", "Reelle oder komplexe Zahl."],
    complexAbs: ["|3+4i|=5", "Reelle oder komplexe Zahl."],
    complexArg: ["\\arg(1+i)=45^\\circ", "Von null verschiedene Zahl.", "Das Argument von 0 ist undefiniert."],
    conjugate: ["\\overline{2+3i}=2-3i", "Reelle oder komplexe Zahl."],
    baseNot: ["\\operatorname{NOT}(0)=-1", "32 Bit im Zweierkomplement."],
    baseNeg: ["\\operatorname{Neg}(7)=-7", "Vorzeichenbehaftete 32-Bit-Zahl.", "Das Negieren von −2147483648 führt zum Überlauf."],
    vector2: ["\\begin{pmatrix}1\\\\2\\end{pmatrix}", "Zwei reelle Komponenten, auch Brüche und Wurzeln."],
    vector3: ["\\begin{pmatrix}1\\\\2\\\\3\\end{pmatrix}", "Drei reelle Komponenten, auch Brüche und Wurzeln."],
    vectorAbs: ["\\lVert(3;4)\\rVert=5", "Vektor mit zwei oder drei Komponenten."],
    vectorAngle: ["\\angle((1;0);(0;1))=90^\\circ", "Zwei gleichdimensionale Vektoren ungleich null.", "Für Nullvektoren ist der Winkel undefiniert."],
    vectorUnit: ["\\left(\\frac35;\\frac45\\right)", "Normiert (3;4) auf Länge 1.", "Der Nullvektor kann nicht normiert werden."],
    matrixDet: ["\\det\\begin{pmatrix}2&1\\\\1&1\\end{pmatrix}=1", "Quadratische Matrix bis 4 × 4.", "Rechteckige Matrizen sind ungültig."],
    matrixInv: ["\\begin{pmatrix}2&1\\\\1&1\\end{pmatrix}^{-1}=\\begin{pmatrix}1&-1\\\\-1&2\\end{pmatrix}", "Invertierbare quadratische Matrix bis 4 × 4.", "Eine singuläre Matrix besitzt keine Inverse."],
    matrixTranspose: ["(1\\;2)^\\mathsf{T}=\\begin{pmatrix}1\\\\2\\end{pmatrix}", "Rechteckige oder quadratische Matrix bis 4 × 4."],
    matrixAbs: ["\\operatorname{Abs}\\begin{pmatrix}-2&1\\end{pmatrix}=\\begin{pmatrix}2&1\\end{pmatrix}", "Bildet den Betrag jedes Eintrags."],
    matrixRef: ["\\operatorname{REF}\\begin{pmatrix}1&2\\\\2&4\\end{pmatrix}=\\begin{pmatrix}1&2\\\\0&0\\end{pmatrix}", "Rechteckige oder quadratische Matrix. Rationale Einträge bleiben exakt."],
    matrixRref: ["\\operatorname{RREF}\\begin{pmatrix}1&2\\\\2&4\\end{pmatrix}=\\begin{pmatrix}1&2\\\\0&0\\end{pmatrix}", "Rechteckige oder quadratische Matrix. Rationale Einträge bleiben exakt."],
    matrixIdentity: ["I_2=\\begin{pmatrix}1&0\\\\0&1\\end{pmatrix}", "Ganze Ordnung von 1 bis 4.", "Ordnung 5 überschreitet die Grenze."],
    "sheet-sum": ["\\operatorname{Sum}(\\mathrm{A1:A3})=1", "Für 1/3, 1/6, 1/2. Leere Zellen zählen nicht mit.", "Ein fehlerhafter Bezug wird gemeldet."],
    "sheet-mean": ["\\operatorname{Mean}(\\mathrm{A1:A3})=\\frac13", "Für 1/3, 1/6, 1/2. Leere Zellen zählen nicht mit.", "Ein vollständig leerer Bereich hat keinen Mittelwert."],
    "sheet-min": ["\\operatorname{Min}(\\mathrm{A1:A3})=\\frac16", "Für 1/3, 1/6, 1/2. Leere Zellen zählen nicht mit.", "Ein vollständig leerer Bereich hat kein Minimum."],
    "sheet-max": ["\\operatorname{Max}(\\mathrm{A1:A3})=\\frac12", "Für 1/3, 1/6, 1/2. Leere Zellen zählen nicht mit.", "Ein vollständig leerer Bereich hat kein Maximum."],
  };

  const modeExamples = {
    real: [
      ["Grundrechenarten", "Zifferntasten und Rechenzeichen", "2+3\\cdot4=14", "Tastatur: +, -, *, / und Return. Division durch 0 ist undefiniert."],
      ["Periodische Dezimalzahl", "Taste mit Überstrich", "0{,}1\\overline{6}=\\frac16", "Gib 0,1 ein, tippe auf den Überstrich und gib 6 ein.", "wissenschaftlich"],
      ["Vektorsyntax", "Raute mit Klammer- und Kommataste", "\\left[3;4\\right]",
        "Mit der Raute werden runde zu eckigen Klammern und das Komma zum Semikolon. Auf der Tastatur kannst du [ ] und ; direkt eingeben. Semikolons trennen zwei oder drei Komponenten.", "wissenschaftlich"],
      ["Klammern und Vorzeichen", "Formeltasten ( und )", "-2^2=-4,\\quad(-2)^2=4", "Schließe jede Gruppe. Die Potenz bindet stärker als das Vorzeichen."],
      ["Brüche", "Bruchtaste oder /", "\\frac13\\cdot3=1", "Der Nenner muss von 0 verschieden sein. Pfeiltasten und Antippen wechseln zwischen den Feldern."],
      ["Potenzen und Wurzeln", "Potenz- und Wurzeltasten", "2^3=8,\\quad\\sqrt{8}=2\\sqrt2,\\quad\\sqrt[3]{-8}=-2", "Tastatur: ^ öffnet die Potenz. Die Raute mit der Wurzeltaste öffnet eine Wurzel mit ganzzahligem Index ab 2. Gerade Wurzeln aus negativen Zahlen sind undefiniert.", "wissenschaftlich"],
      ["Speicher und Variablen", "Menü → Speicher", "A=2\\Rightarrow A+3=5", "Wähle die Variable, speichere einen Wert oder setze Werte im Variablenwerkzeug ein. Der Verlauf öffnet sich beim Scrollen nach oben.", "wissenschaftlich"],
      ["Einstellungen", "Statuszeile", "\\frac17=0{,}\\overline{142857}", "Tippe auf Winkel, Zahlenformat oder Darstellung. Unter Norm sind periodische Ausgaben bis 40 Nachkommastellen exakt. Längere Perioden erscheinen gerundet.", "wissenschaftlich"],
    ],
    algebra: [
      ["Vektor- und Matrixtasten", "Skalar / Vektor/Matrix neben der Raute", "(1;2)\\circ(3;4)=11",
        "Die Taste mit zwei oder drei Kästchen öffnet einen Vektor. Im Formeltastenfeld findest du Skalarprodukt, Kreuzprodukt, Betrag, Winkel und Normierung direkt. Das Semikolon wechselt zwischen den Feldern."],
      ["Matrizen", "Zeilen und Spalten wählen, dann Matrix-Taste", "\\det\\begin{pmatrix}2&1\\\\1&1\\end{pmatrix}=1",
        "1 bis 4 Zeilen und Spalten. Die Matrixfunktionen stehen in derselben Tastenansicht. Die Raute schaltet REF und RREF frei."],
    ],
    complex: [
      ["Komplex rechnen", "Formeltaste i oder Tastatur i", "(1+i)^2=2i", "Grundrechenarten und ganzzahlige Potenzen. Division durch 0 ist undefiniert."],
      ["Kartesisch oder polar", "Statuszeile und Polartaste", "2\\angle45^\\circ=\\sqrt2+i\\sqrt2", "Die Darstellung lässt sich umschalten. Die aktive Winkeleinheit gilt, sofern keine Einheit eingetragen ist."],
    ],
    base: [
      ["Basiswechsel und Eingabe", "Binär, Oktal, Dezimal oder Hexadezimal in der Anzeige", "1111_2+1_2=10000_2=10_{16}", "Ziffern müssen zur Basis passen. A bis F lassen sich für Hex auch tippen."],
      ["Ganzzahlrechnung", "Ziffernblock", "7\\mathbin{:}2=3", "32 Bit im Zweierkomplement. Die Division schneidet Richtung null ab. Division durch 0 und Überlauf ergeben Fehler."],
      ["AND, OR, XOR und XNOR", "Bitoperationen im oberen Tastenfeld", "1010_2\\mathbin{\\mathrm{AND}}1100_2=1000_2", "Tastatur: &, | und ^ für AND, OR und XOR. XNOR ergänzt XOR bitweise über alle 32 Stellen."],
    ],
    vector: [
      ["Vektorrechnung", "Taste mit zwei oder drei Kästchen und Ziffernblock", "(1;2)\\circ(3;4)=11", "Für Addition, Subtraktion und Skalarprodukt müssen die Dimensionen gleich sein. Mit einer Zahl ist Skalarmultiplikation möglich."],
      ["Kreuzprodukt", "Taste × oder Tastatur X", "(1;2;3)\\times(4;5;6)=(-3;6;-3)", "Zwei dreidimensionale Vektoren."],
      ["Vektorspeicher", "Menü → Vektorspeicher", "\\mathrm{VctA}=\\begin{pmatrix}1\\\\2\\end{pmatrix}", "VctA bis VctD und letzter Vektor VctAns. Ein leerer Speicher meldet einen Fehler."],
    ],
    matrix: [
      ["Matrix bearbeiten und rechnen", "Zeilen und Spalten wählen, dann Matrix-Taste oder m", "\\begin{pmatrix}2&1\\\\1&1\\end{pmatrix}^{2}=\\begin{pmatrix}5&3\\\\3&2\\end{pmatrix}", "1 bis 4 Zeilen und Spalten. Pfeiltasten oder Antippen wechseln Zellen. Addition und Produkt prüfen Dimensionen. Potenzen brauchen eine quadratische Matrix."],
      ["Matrixspeicher", "Menü → Matrixspeicher", "\\mathrm{MatA}=I_2", "MatA bis MatD und letzter Matrixwert MatAns. Ein leerer Speicher meldet einen Fehler."],
    ],
    equation: [
      ["Lineares Gleichungssystem", "Gleichungstyp → Lineares Gleichungssystem", "x+y=1,\\quad x-y=0\\quad\\Rightarrow\\quad x=y=\\frac12", "2 bis 4 Unbekannte. Jede Zeile enthält einen rechten Wert. Return geht zum nächsten Koeffizienten."],
      ["Polynomgleichung", "Gleichungstyp → Polynomgleichung", "x^2-5x+6=0\\quad\\Rightarrow\\quad x\\in\\{2;3\\}", "Grad 2 bis 4 mit leitendem Koeffizienten ungleich 0. Reelle und komplexe Nullstellen mit Vielfachheiten."],
    ],
    inequality: [
      ["Polynomungleichung", "Polynomgrad und Vergleichszeichen wählen", "x^2+2x-3<0\\quad\\Rightarrow\\quad x\\in\\left]-3;1\\right[", "Grad 2 bis 4. Die erste Zelle darf nicht 0 sein. Return übernimmt die Koeffizienten."],
    ],
    ratio: [
      ["x im Zähler", "Verhältnisform → x im Zähler", "3:8=x:12\\quad\\Rightarrow\\quad x=\\frac92", "Die bekannten Nenner müssen ungleich 0 sein."],
      ["x im Nenner", "Verhältnisform → x im Nenner", "3:8=12:x\\quad\\Rightarrow\\quad x=32", "Der bekannte Nenner und die Lösung x müssen ungleich 0 sein."],
    ],
    check: [
      ["Zahlen vergleichen", "Vergleichstasten oder Zeichen per Tastatur", "3<\\pi<4", "Definition prüfen und Return drücken. Unentscheidbare Näherungsvergleiche bleiben offen."],
      ["Polynomidentität prüfen", "Gleichheit mit freien x-Termen", "(x+1)(x+5)=x^2+6x+5", "Rationale Koeffizienten und nichtnegative ganzzahlige Potenzen. Außerhalb der unterstützten Klasse bleibt die Prüfung offen."],
    ],
    statistics: [
      ["Daten und Kennzahlen", "Daten eingeben → Kennzahlen", "\\bar x=\\frac{1+1+3}{3}=\\frac53", "Eine oder zwei Variablen, optional mit ganzzahligen Häufigkeiten ab 0. Unvollständige Paare werden markiert."],
      ["Regression und Schätzung", "Zwei Variablen → Regression → Modell", "y=1+2x\\quad\\Rightarrow\\quad \\hat y(4)=9", "Sieben Modelle. Die Definitionsbereiche der Transformationen und die Streuung der Daten werden geprüft."],
      ["Lineare Regression", "Regression → Linear", "y=1+2x\\quad((1;3),(2;5),(3;7))", "Verschiedene x-Werte sind erforderlich."],
      ["Quadratische Regression", "Regression → Quadratisch", "y=1+2x+x^2\\quad((0;1),(1;4),(2;9))", "Mindestens drei unabhängige Stützstellen."],
      ["Logarithmische Regression", "Regression → Logarithmisch", "y=2+3\\ln x\\quad((1;2),(\\mathrm e;5),(\\mathrm e^2;8))", "Alle x-Werte müssen positiv sein."],
      ["Exponentielle Regression mit e", "Regression → Exponentiell mit e", "y=2\\mathrm e^x\\quad((0;2),(1;2\\mathrm e),(2;2\\mathrm e^2))", "Alle y-Werte müssen positiv sein."],
      ["Exponentielle Regression mit Basis", "Regression → Exponentiell mit Basis", "y=2\\cdot3^x\\quad((0;2),(1;6),(2;18))", "Alle y-Werte müssen positiv sein."],
      ["Potenzregression", "Regression → Potenzmodell", "y=3x^2\\quad((1;3),(2;12),(4;48))", "Alle x- und y-Werte müssen positiv sein."],
      ["Inverse Regression", "Regression → Invers", "y=1+\\frac4x\\quad((1;5),(2;3),(4;2))", "Alle x-Werte müssen ungleich 0 sein."],
    ],
    distribution: [
      ["Normaldichte", "Verteilungsart → Normaldichte", "f(0)=\\frac1{\\sqrt{2\\pi}}\\approx0{,}39894228", "Wert, Mittelwert und positive Standardabweichung."],
      ["Kumulative Normalverteilung", "Verteilungsart → Normal kumulativ", "P(-1\\le Z\\le1)\\approx0{,}68268949", "Untere Grenze höchstens obere Grenze. Unendliche Grenzen sind zulässig."],
      ["Inverse Normalverteilung", "Verteilungsart → Normal invers", "P(Z\\le1{,}95996398)\\approx0{,}975", "Fläche zwischen 0 und 1 und positive Standardabweichung."],
      ["Binomial einzeln und kumulativ", "Verteilungsart → Binomial einzeln oder kumulativ", "P(X=2)=\\frac38,\\quad P(X\\le1)=\\frac12\\quad(n=3,p=\\tfrac12)", "n und k ganzzahlig von 0 bis 10⁶, p zwischen 0 und 1. Bis zu 45 Listeneinträge."],
      ["Poisson einzeln und kumulativ", "Verteilungsart → Poisson einzeln oder kumulativ", "P(X=0)\\approx0{,}13533528,\\quad P(X\\le1)\\approx0{,}40600585\\quad(\\lambda=2)", "k ganzzahlig und λ reell je von 0 bis 10⁶. Bis zu 45 Listeneinträge."],
    ],
    table: [
      ["Eine oder zwei Wertetabellen", "Tabellenart wählen, Funktionen und Bereich eingeben", "f(x)=x^2,\\quad (f(-1);f(0);f(1))=(1;0;1)", "Positive Schrittweite, Start höchstens Ende. Bis zu 45 Zeilen für eine und 30 für zwei Funktionen. Fehler betreffen nur die jeweilige Zelle."],
    ],
    spreadsheet: [
      ["Zellen und Bezüge", "Zelle antippen oder Pfeiltasten, F2 zum Bearbeiten", "\\mathrm{A2}\\cdot2\\;\\longrightarrow\\;\\mathrm{A3}\\cdot2", "A1 bis E45. $ fixiert Zeile oder Spalte. Return übernimmt. Kopieren und Füllen verschieben nur relative Anteile."],
      ["Verschieben und Neuberechnung", "Ausschneiden / Einfügen und Automatisch / Manuell", "\\operatorname{Sum}(\\mathrm{A1:A3})=1", "Beim Verschieben bleiben Formeladressen erhalten. Zirkelbezüge werden an den beteiligten Zellen markiert."],
    ],
  };

  function helpExampleFor(command) {
    if (Object.hasOwn(commandExamples, command.id)) return commandExamples[command.id];
    if (command.id.startsWith("matrix")) {
      const parts = command.slots.map((_, i) => String(i + 1));
      return [command.tex(parts, false), "Reelle Zellen. Pfeiltasten, Semikolon oder Antippen wechseln das Feld.", "Leere Zellen müssen ergänzt werden."];
    }
    if (/^(?:mat|vct|var):/.test(command.id)) {
      return [command.tex([], false), command.id.startsWith("var:") ?
        "Vor der Rechnung kannst du im Menü Speicher einen Wert zuweisen." : "Der Speicher muss einen Wert der passenden Form enthalten."];
    }
    const reference = command.reference;
    if (reference.value !== undefined) {
      return [command.tex([], false) + (reference.exact ? "=" : "\\approx ") + numberTex(reference.value.replace("e+", "e")) + unitTex(reference.unit),
        "Konstante ohne Parameter. Datenstand " + reference.date + "."];
    }
    const { factor, offset, reverse } = reference;
    const shift = offset === "0" ? "" : (offset.startsWith("-") ? "" : "+") + offset;
    const scale = typeof factor === "number" ? numberTex(String(factor)) : fractionValue(factor);
    const scaleTex = typeof scale === "string" ? scale : scale.denominator === 1n ?
      scale.numerator.toString() : "\\frac{" + scale.numerator + "}{" + scale.denominator + "}";
    const offsetTex = shift ? numberTex(shift) : "";
    const formula = reverse ? "\\frac{1" + (offsetTex ? "-\\left(" + numberTex(offset) + "\\right)" : "") + "}{" + scaleTex + "}" :
      scaleTex + offsetTex;
    return [command.tex(["1"], false) + (typeof factor === "number" ? "\\approx " : "=") + formula,
      "Endlicher reeller Wert. Temperaturumrechnungen verschieben den Nullpunkt."];
  }

  function helpRoute(command, route) {
    if (command.hiddenInMenu && command.id.startsWith("matrix")) return "Zeilen und Spalten wählen, dann Matrix-Taste oder Tastatur m.";
    if (periodicCommands.has(command.id)) {
      return "Ganzzahl und gegebenenfalls Vorperiode eingeben, die Taste mit dem Überstrich antippen und die Periode eingeben.";
    }
    if (route?.shifted) return "Shift halten oder den orangefarbenen Diamanten antippen, dann die orange Zweitfunktion wählen.";
    if (route) return "Taste im Rechenfeld drücken oder antippen.";
    return "Menü → " + command.group.replace(/^Einheiten · /, "") + " → " + command.label + ". Auswahl per Tab und Return oder per Antippen.";
  }

  const assetUrl = document.currentScript?.src;
  const sharedLinkLimit = 2000;
  const sharedTexLimit = 1400;
  const invalidSharedState = "Der Link enthält keinen gültigen Rechenstand.";
  const sharedResultTooLarge = "Dieser Rechenstand ist zu groß für den Freigabelink. Wähle einen kürzeren Term oder ein kleineres Ergebnis.";
  const sharedSettingValues = {
    mode: ["natural", "linear"], resultMode: ["fraction", "decimal", "mixed", "periodic"],
    notation: ["norm", "fix", "sci", "eng"], angleUnit: ["deg", "rad", "gon"],
    complexForm: ["cartesian", "polar"], radix: [2, 8, 10, 16],
  };
  const sharedSettings = editor => Object.fromEntries([...Object.keys(sharedSettingValues), "digits"]
    .map(name => [name, editor[name]]));

  function packSharedNumber(value) {
    if (!value) return null;
    if (isExact(value)) return ["q", String(value.numerator), String(value.denominator)];
    if (isWord(value)) return ["w", String(value.word)];
    if (value.euler) return ["e"];
    if (value.pi) return ["p", packSharedNumber(value.pi)];
    if (value.radicals) return ["r", value.radicals.map(packSharedNumber)];
    if (value.complex) {
      const real = packSharedNumber(value.complex.real), imaginary = packSharedNumber(value.complex.imaginary);
      return real && imaginary ? ["c", real, imaginary] : null;
    }
    if (value.vector) {
      const entries = value.vector.map(packSharedNumber);
      return entries.every(Boolean) ? ["v", entries] : null;
    }
    if (value.matrix) {
      const rows = value.matrix.map(row => row.map(packSharedNumber));
      return rows.flat().every(Boolean) ? ["m", rows] : null;
    }
    return null;
  }

  function unpackSharedNumber(data, depth = 0) {
    if (!Array.isArray(data) || depth > 3) throw new Error(invalidSharedState);
    const [kind, first, second] = data;
    const integer = text => typeof text === "string" && /^-?(?:0|[1-9]\d{0,127})$/.test(text);
    const unpack = entry => unpackSharedNumber(entry, depth + 1);
    const list = (items, min, max) => Array.isArray(items) && items.length >= min && items.length <= max;
    const scalar = entry => {
      const value = unpack(entry);
      if (value.matrix || value.vector || isWord(value)) throw new Error(invalidSharedState);
      return value;
    };
    if (kind === "q" && data.length === 3 && integer(first) && integer(second) && BigInt(second) > 0n) {
      return fraction(BigInt(first), BigInt(second));
    }
    if (kind === "w" && data.length === 2 && integer(first)) {
      const word = BigInt(first);
      if (word >= -wordLimit && word < wordLimit) return signedWord(word);
    }
    if (kind === "e" && data.length === 1) return { euler: true };
    if (kind === "p" && data.length === 2) {
      const value = unpack(first);
      if (isExact(value)) return piValue(value);
    }
    if (kind === "r" && data.length === 2 && list(first, 4, 4)) {
      const values = first.map(unpack);
      if (values.every(isExact)) return radicalValue(values);
    }
    if (kind === "c" && data.length === 3) {
      const real = scalar(first), imaginary = scalar(second);
      if (!real.complex && !imaginary.complex) return complexValue(real, imaginary);
    }
    if (!depth && kind === "v" && data.length === 2 && list(first, 2, 3)) {
      return { vector: first.map(scalar) };
    }
    if (!depth && kind === "m" && data.length === 2 && list(first, 1, 4) &&
        first.every(row => list(row, 1, 4) && row.length === first[0].length)) {
      return { matrix: first.map(row => row.map(scalar)) };
    }
    throw new Error(invalidSharedState);
  }

  function renderSharedMath(target, tex) {
    if (typeof tex !== "string" || !tex.length || tex.length > sharedTexLimit || /[\u0000-\u001f]/.test(tex)) {
      throw new Error(invalidSharedState);
    }
    const katex = document[katexKey];
    if (katex) katex.render(tex, target, { ...katexOptions, maxExpand: 300, maxSize: 12 });
    else target.textContent = tex;
  }

  function sharedNumberTex(value, settings) {
    const { tex, rounded } = formatValue(value, settings);
    return (rounded ? "\\approx " : "") + tex;
  }

  function renderSharedState(target, snapshot) {
    if (!snapshot || snapshot.v !== 1 || typeof snapshot.mode !== "string" || !Object.hasOwn(calculationModes, snapshot.mode) ||
        Object.keys(snapshot).some(key => !["v", "mode", "settings", "term", "result"].includes(key))) {
      throw new Error(invalidSharedState);
    }
    const { term, result, settings } = snapshot;
    if ((!term && !result) || !settings || typeof settings !== "object" ||
        Object.keys(settings).length !== Object.keys(sharedSettingValues).length + 1 ||
        !Number.isInteger(settings.digits) || settings.digits < 0 || settings.digits > 15 ||
        Object.entries(sharedSettingValues).some(([key, choices]) => !choices.includes(settings[key]))) {
      throw new Error(invalidSharedState);
    }
    const fragment = document.createDocumentFragment();
    const mode = document.createElement("p");
    const angle = displaySettings.angleUnit[1].find(([id]) => id === settings.angleUnit)[2];
    mode.textContent = calculationModes[snapshot.mode] + " · " + angle;
    mode.className = "lia-share-mode";
    fragment.append(mode);

    const addMath = (label, tex) => {
      const section = document.createElement("section");
      const heading = document.createElement("h2");
      heading.textContent = label;
      const math = document.createElement("div");
      math.className = "lia-share-math";
      math.tabIndex = 0;
      renderSharedMath(math, tex);
      section.append(heading, math);
      fragment.append(section);
    };

    if (term !== undefined) addMath("Term", term);
    if (result !== undefined) {
      if (!Array.isArray(result)) throw new Error(invalidSharedState);
      if (result[0] === "value" && result.length === 2) {
        const value = unpackSharedNumber(result[1]);
        const shown = sharedNumberTex(value, settings);
        const exact = sharedNumberTex(value, { ...settings, mode: "natural", notation: "norm", resultMode: "fraction" });
        addMath("Ergebnis", shown);
        if (!exact.startsWith("\\approx ") && exact !== shown) addMath("Exakte Darstellung", exact);
      } else if (result[0] === "tex" && (result.length === 2 || result.length === 3)) {
        addMath("Ergebnis", result[1]);
        if (result.length === 3) addMath("Exakte Darstellung", result[2]);
      } else throw new Error(invalidSharedState);
    }
    target.replaceChildren(fragment);
  }

  function encodeSharedState(snapshot) {
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
    return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  }

  function decodeSharedState(hash) {
    if (hash.length > sharedLinkLimit) throw new Error(sharedResultTooLarge);
    if (!/^#v1=[A-Za-z0-9_-]+$/.test(hash)) throw new Error(invalidSharedState);
    const bytes = Uint8Array.from(atob(hash.slice(4).replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  }

  function openSharedResult(view) {
    const target = view.querySelector(".lia-share-preview");
    const error = view.querySelector("[role='alert']");
    const refresh = () => {
      try {
        renderSharedState(target, decodeSharedState(location.hash));
        error.textContent = "";
      } catch (issue) {
        target.replaceChildren();
        error.textContent = issue.message === sharedResultTooLarge ? issue.message : invalidSharedState;
      }
    };
    window.addEventListener("hashchange", refresh);
    refresh();
  }

  class CalculatorWindow {
    constructor(launcher) {
      this.launcher = launcher;
      const profile = launcher.closest(".lia-calculator").dataset.profile;
      this.editor = new FormulaEditor(!profile || profile === "wissenschaftlich" ? "wissenschaftlich" : "grundlagen");
      this.editors = new Map([["real", this.editor]]);
      this.shiftAssignments = new Map();
      this.shiftHeld = false;
      this.shiftLatched = false;
      this.panel = this.createPanel();
      this.displayResizeObserver = new ResizeObserver(() => {
        if (!this.panel.open || this.resizeFrame !== undefined) return;
        this.resizeFrame = requestAnimationFrame(() => {
          this.resizeFrame = undefined;
          if (!this.panel.open) return;
          this.fitTape();
          this.layout();
          this.revealCaret();
          this.fitMenuMath();
        });
      });
      launcher.setAttribute("aria-controls", this.panel.id);
    }

    toggle() {
      if (this.panel.open) {
        this.minimize();
      } else {
        this.open();
      }
    }

    open() {
      document.body.append(this.panel);
      this.panel.show();
      this.fitTape(true);
      this.layout();
      this.revealCaret();
      this.displayResizeObserver.observe(this.panel);
      this.displayResizeObserver.observe(this.display);
      this.displayResizeObserver.observe(this.displayContent);
      this.launcher.setAttribute("aria-expanded", "true");

      this.viewportEvents = new AbortController();
      const options = { signal: this.viewportEvents.signal };
      if (this.shiftButton) {
        window.addEventListener("keyup", event => {
          if (event.key === "Shift") this.setShiftHeld(event.shiftKey);
        }, options);
        window.addEventListener("blur", () => this.setShiftHeld(false), options);
      }
      window.addEventListener("resize", this.layout, options);
      window.visualViewport?.addEventListener("resize", this.layout, options);
      window.visualViewport?.addEventListener("scroll", this.layout, options);
    }

    minimize = () => {
      if (!this.panel.open) return;

      this.endDrag();
      this.clearTransfer();
      if (this.shiftHeld || this.shiftLatched) {
        this.shiftHeld = this.shiftLatched = false;
        this.renderShift();
      }
      this.viewportEvents?.abort();
      this.displayResizeObserver.disconnect();
      this.launcher.setAttribute("aria-expanded", "false");
      this.panel.close();
    };

    createPanel() {
      const panel = document.createElement("dialog");
      panel.className = "lia-calculator-window";
      panel.dataset.profile = this.editor.profile;
      panel.dataset.calculationMode = this.editor.calculationMode;
      const wrapper = this.launcher.closest(".lia-calculator");
      panel.id = `lia-calculator-${wrapper.dataset.uid}`;

      const titlebar = document.createElement("header");
      titlebar.className = "lia-calculator-titlebar";
      const title = document.createElement("span");
      title.id = `${panel.id}-title`;
      title.textContent = "Taschenrechner";
      panel.setAttribute("aria-labelledby", title.id);

      const minimize = document.createElement("button");
      minimize.type = "button";
      minimize.className = "lia-calculator-minimize";
      minimize.title = "Minimieren";
      minimize.setAttribute("aria-label", "Minimieren");
      minimize.addEventListener("click", this.minimize);

      this.controls = this.createControls();
      const content = document.createElement("div");
      content.className = "lia-calculator-panel-content";
      content.append(this.controls);
      if (this.scienceDrawer) {
        content.append(this.scienceDrawer);
        this.functionsButton = this.toolButton("☰", () => this.toggleFunctionsMenu());
        this.functionsButton.classList.add("lia-calculator-menu-button");
        this.functionsButton.setAttribute("aria-label", this.editor.profile === "grundlagen" ? "Rechnerhilfe öffnen" : "Funktionsmenü");
        this.functionsButton.title = this.functionsButton.getAttribute("aria-label");
        this.functionsButton.setAttribute("aria-controls", this.scienceDrawer.id);
        this.functionsButton.setAttribute("aria-expanded", "false");
        titlebar.append(this.functionsButton);
      }
      titlebar.append(title, minimize);
      panel.append(titlebar, content);
      panel.addEventListener("keydown", this.handleKey);
      if (this.shiftButton) {
        panel.addEventListener("focusout", event => {
          if (!panel.contains(event.relatedTarget)) this.setShiftHeld(false);
        });
      }
      titlebar.addEventListener("pointerdown", this.startDrag);
      titlebar.addEventListener("pointermove", this.moveDrag);
      titlebar.addEventListener("lostpointercapture", this.endDrag);
      return panel;
    }

    createControls() {
      const controls = document.createElement("div");
      controls.className = "lia-calculator-controls";

      this.display = document.createElement("div");
      this.display.className = "lia-calculator-display";
      this.display.setAttribute("role", "group");
      this.display.setAttribute("aria-label", "Rechneranzeige");
      this.display.setAttribute("autofocus", "");
      this.display.tabIndex = 0;
      this.displayContent = document.createElement("div");
      this.displayContent.className = "lia-calculator-display-content";
      this.displayValue = document.createElement("span");
      this.displayValue.className = "lia-calculator-display-value";
      this.displayValue.addEventListener("click", this.selectCursor);

      this.resultValue = document.createElement("output");
      this.resultValue.className = "lia-calculator-result";
      this.resultValue.setAttribute("aria-label", "Ergebnis");
      this.displayContent.append(this.displayValue, this.resultValue);
      this.display.append(this.displayContent);

      this.message = document.createElement("div");
      this.message.className = "lia-calculator-message";
      this.message.setAttribute("role", "status");

      this.transferCancel = this.toolButton("Abbrechen", () => this.cancelTransferSelection());
      this.transferCancel.classList.add("lia-calculator-transfer-cancel");
      this.transferCancel.hidden = true;

      this.scienceDrawer = document.createElement("div");
      this.scienceDrawer.className = "lia-calculator-science-drawer";
      this.scienceDrawer.id = "lia-calculator-tools-" + this.launcher.closest(".lia-calculator").dataset.uid;
      this.scienceDrawer.hidden = true;
      this.scienceDrawer.setAttribute("role", "region");
      this.scienceDrawer.setAttribute("aria-label", "Funktionsmenü");
      this.scienceDrawer.lang = "de";

      const screen = document.createElement("div");
      screen.className = "lia-calculator-screen";
      screen.append(this.createDisplaySettings());
      controls.append(screen, this.message, this.transferCancel);

      if (this.editor.profile === "wissenschaftlich") {
        this.tape = document.createElement("div");
        this.tape.className = "lia-calculator-tape";
        this.followInput = true;
        this.tape.addEventListener("scroll", () => {
          this.followInput = this.tape.scrollHeight - this.tape.clientHeight - this.tape.scrollTop <= 2;
        });
        this.historyList = document.createElement("div");
        this.historyList.className = "lia-calculator-history";
        this.historyList.setAttribute("role", "group");
        this.historyList.setAttribute("aria-label", "Frühere Rechnungen");
        this.display.setAttribute("aria-description", "Für frühere Rechnungen nach oben scrollen oder Bild auf drücken");
        this.tape.append(this.historyList, this.display);
        const distribution = this.createDistributionControls();
        screen.append(this.createStatisticsControls(), distribution.selector, this.createValueTableControls(),
          this.createSpreadsheetControls(), this.tape);

        screen.append(this.createDisplayActions(), this.createEquationControls(), this.createComparisonControls(), distribution.controls);
      } else {
        screen.append(this.display);
      }

      this.formulaKeypad = this.createFormulaKeypad();
      this.numberKeypad = this.createNumberKeypad();
      controls.append(this.formulaKeypad, this.numberKeypad);
      this.renderDisplay();
      return controls;
    }

    switchCalculationMode(mode, showMenu = true) {
      if (this.editor.profile !== "wissenschaftlich" || !Object.hasOwn(calculationModes, mode)) return;
      if (this.editor.calculationMode !== mode) {
        this.clearTransfer();
        if (!this.editors.has(mode)) {
          const editor = new FormulaEditor(this.editor.profile, mode);
          for (const setting of Object.keys(displaySettings)) editor[setting] = this.editor[setting];
          this.editors.set(mode, editor);
        }
        this.editor = this.editors.get(mode);
        this.panel.dataset.calculationMode = mode;
        this.modeIndicator.textContent = calculationModes[mode];
        this.shiftLatched = this.shiftHeld = false;
        this.shiftAssignments.clear();
        const formulas = this.createFormulaKeypad();
        const numbers = this.createNumberKeypad();
        this.formulaKeypad.replaceWith(formulas);
        this.numberKeypad.replaceWith(numbers);
        this.formulaKeypad = formulas;
        this.numberKeypad = numbers;
        this.renderShift();
        this.renderDisplay();
      }
      if (showMenu) this.renderFunctionsMenu();
    }

    createFormulaKeypad() {
      const { calculationMode, profile } = this.editor;
      const layout = formulaKeyLayout(calculationMode, profile);
      const keypad = this.createKeypad(layout, "lia-calculator-formula-keys", "Formeltasten");
      if (this.editor.calculationMode === "vector") {
        const row = document.createElement("div");
        row.className = "lia-calculator-formula-row";
        keypad.prepend(row);
        for (const [key] of vectorKeys) {
          const button = keypad.querySelector('[data-key="' + key + '"]');
          button.title = button.getAttribute("aria-label");
          row.append(button);
        }
      }
      return keypad;
    }

    createNumberKeypad() {
      const { calculationMode, profile } = this.editor;
      const layout = numberKeyLayout(calculationMode, profile);
      return this.createKeypad(layout, "lia-calculator-keypad", "Ziffern und Rechenzeichen");
    }

    createSettingButton(name) {
      const button = this.toolButton("", () => this.cycleSetting(name));
      button.dataset.setting = name;
      button.title = displaySettings[name][0] + " wechseln";
      this.settingButtons.set(name, button);
      return button;
    }

    createDisplaySettings() {
      const status = document.createElement("div");
      status.className = "lia-calculator-status";
      status.setAttribute("role", "group");
      status.setAttribute("aria-label", "Anzeigeeinstellungen");
      const scientific = this.editor.profile === "wissenschaftlich";
      this.settingButtons = new Map();
      const names = scientific ? ["angleUnit", "notation", "digits", "mode", "resultMode"] : ["mode", "resultMode"];
      for (const name of names) status.append(this.createSettingButton(name));
      this.radixButtons = new Map();
      if (scientific) {
        const labels = { 2: "BIN", 8: "OCT", 10: "DEC", 16: "HEX" };
        for (const [value, label] of Object.entries(labels)) {
          const radix = Number(value);
          const button = this.toolButton("", () => {
            this.editor.radix = radix;
            this.renderDisplay();
          });
          button.dataset.radix = value;
          button.setAttribute("aria-label", radixNames[radix] + " (Basis " + value + ")");
          renderMath(button, "\\textsf{" + label + "}", label);
          this.radixButtons.set(radix, button);
          status.append(button);
        }
      }
      return status;
    }

    createDisplayActions() {
      const actions = document.createElement("div");
      actions.className = "lia-calculator-display-actions";

      this.shiftButton = this.toolButton("◆", () => {
        this.shiftLatched = !this.shiftLatched;
        this.renderShift();
      });
      this.shiftButton.classList.add("lia-calculator-shift-button");
      this.shiftButton.setAttribute("aria-label", "Zweitbelegung (Shift)");
      this.shiftButton.setAttribute("aria-pressed", "false");
      this.shiftButton.title = "Zweitbelegung für die nächste belegte Taste";

      this.algebraButton = this.toolButton("Skalar", () => {
        const mode = this.editor.calculationMode === "algebra" ? "real" : "algebra";
        this.switchCalculationMode(mode, false);
      });
      this.algebraButton.classList.add("lia-calculator-algebra-toggle");
      this.algebraButton.setAttribute("aria-label", "Skalar oder Vektor/Matrix");
      this.algebraButton.title = "Zwischen Skalar- und Vektor-/Matrixtasten wechseln";

      this.modeIndicator = document.createElement("span");
      this.modeIndicator.className = "lia-calculator-mode-indicator";
      this.modeIndicator.setAttribute("aria-live", "polite");
      this.modeIndicator.textContent = calculationModes[this.editor.calculationMode];

      this.nextFieldButton = this.toolButton("→", () => {
        this.updateDisplay("nextField");
        this.display.focus({ preventScroll: true });
      });
      this.nextFieldButton.classList.add("lia-calculator-next-field");

      actions.append(this.shiftButton, this.algebraButton, this.nextFieldButton, this.createSettingButton("matrixRows"),
        this.createSettingButton("matrixColumns"), this.modeIndicator, this.createSettingButton("complexForm"));
      return actions;
    }

    createEquationControls() {
      const controls = document.createElement("div");
      controls.className = "lia-calculator-equation-controls";
      controls.setAttribute("role", "group");
      controls.setAttribute("aria-label", "Koeffizientenraster");
      const type = document.createElement("select");
      type.setAttribute("aria-label", "Gleichungstyp");
      for (const [value, label] of Object.entries(equationTypes)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        type.append(option);
      }

      const size = document.createElement("select");
      for (const value of [2, 3, 4]) {
        const option = document.createElement("option");
        option.value = String(value);
        size.append(option);
      }
      const configure = () => {
        this.editor.configureEquation(type.value, Number(size.value));
        this.renderDisplay();
      };
      type.addEventListener("change", configure);
      size.addEventListener("change", configure);
      const edit = this.toolButton("Koeffizienten bearbeiten", () => {
        this.editor.setCursor(position(this.editor.root.items[0].fields[0]));
        this.renderDisplay();
        this.resumeEditing();
      });
      const comparisons = document.createElement("div");
      comparisons.className = "lia-calculator-comparisons";
      comparisons.setAttribute("role", "group");
      comparisons.setAttribute("aria-label", "Vergleichszeichen");
      const comparisonButtons = new Map();
      for (const [value, { tex, label }] of Object.entries(inequalityComparisons)) {
        const button = this.toolButton("", () => this.updateDisplay(value));
        button.setAttribute("aria-label", label);
        button.title = label;
        renderMath(button, tex, value);
        comparisons.append(button);
        comparisonButtons.set(value, button);
      }
      const forms = document.createElement("div");
      forms.className = "lia-calculator-ratio-forms";
      forms.setAttribute("role", "group");
      forms.setAttribute("aria-label", "Verhältnisform");
      const formButtons = new Map();
      for (const [value, { label, third }] of Object.entries(ratioForms)) {
        const button = this.toolButton("", () => {
          this.editor.configureEquation(value);
          this.renderDisplay();
        });
        button.setAttribute("aria-label", label);
        button.title = label;
        renderMath(button, ratioTex(value, ["a", "b", third]), label);
        forms.append(button);
        formButtons.set(value, button);
      }
      controls.append(type, size, comparisons, forms, edit);
      this.equationControls = { controls, type, size, comparisons, comparisonButtons, forms, formButtons, edit };
      return controls;
    }

    renderEquationControls() {
      if (!this.equationControls) return;
      const { controls, type, size, comparisons, comparisonButtons, forms, formButtons, edit } = this.equationControls;
      const { calculationMode } = this.editor;
      const hasGrid = coefficientModes.has(calculationMode);
      controls.hidden = !hasGrid;
      if (!hasGrid) {
        this.display.setAttribute("aria-description", "Für frühere Rechnungen nach oben scrollen oder Bild auf drücken");
        return;
      }

      const node = this.editor.root.items[0];
      const polynomial = node.type === "polynomial";
      const inequality = calculationMode === "inequality";
      const ratio = calculationMode === "ratio";
      type.hidden = inequality || ratio;
      size.hidden = ratio;
      type.value = node.type;
      forms.hidden = !ratio;
      for (const [value, button] of formButtons) {
        button.setAttribute("aria-pressed", String(node.type === value));
      }
      comparisons.hidden = !inequality;
      for (const [value, button] of comparisonButtons) {
        button.setAttribute("aria-pressed", String(node.comparison === value));
      }
      const sizeLabel = polynomial ? "Polynomgrad" : "Anzahl Unbekannte";
      if (size.getAttribute("aria-label") !== sizeLabel) {
        size.setAttribute("aria-label", sizeLabel);
        for (const option of size.options) {
          option.textContent = polynomial ? "Grad " + option.value : option.value + " Unbekannte";
        }
      }
      size.value = String(node.size);
      edit.hidden = !this.editor.result;

      const index = node.fields.indexOf(fieldInGrid(this.editor.cursor.row, node));
      let name;
      if (ratio) name = "Wert für " + ["a", "b", ratioForms[node.type].third][index];
      else if (polynomial) name = "Koeffizient von Grad " + (node.size - index);
      else name = "Zeile " + (Math.floor(index / node.columns) + 1) + ", Spalte " + (index % node.columns + 1);
      this.display.setAttribute("aria-description", "Aktives Feld " + name + ". Mit Return weiter oder berechnen.");
    }

    createDistributionControls() {
      const selector = document.createElement("div");
      selector.className = "lia-calculator-distribution-selector";
      const variant = document.createElement("select");
      variant.setAttribute("aria-label", "Verteilungsart");
      for (const [value, { label, short }] of Object.entries(distributionVariants)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = short ?? label;
        variant.append(option);
      }
      variant.addEventListener("change", () => {
        this.editor.configureDistribution(variant.value);
        this.renderDisplay();
      });

      const views = document.createElement("div");
      views.className = "lia-distribution-actions";
      views.setAttribute("role", "group");
      views.setAttribute("aria-label", "Verteilungseingabe");
      const single = this.toolButton("Einzelwert", () => {
        this.editor.configureDistribution(variant.value, false);
        this.resumeDistributionEditing();
      });
      const list = this.toolButton("Liste", () => {
        this.editor.configureDistribution(variant.value, true);
        this.resumeDistributionEditing();
      });
      views.append(single, list);
      selector.append(variant, views);

      const controls = document.createElement("div");
      controls.className = "lia-calculator-distribution-controls";
      const infinity = document.createElement("div");
      infinity.className = "lia-distribution-actions";
      const infinityButtons = [-1, 1].map(sign => {
        const button = this.toolButton("", () => {
          this.editor.setDistributionInfinity(sign);
          this.resumeDistributionEditing();
        });
        button.setAttribute("aria-label", sign < 0 ? "Minus unendlich" : "Plus unendlich");
        renderMath(button, sign < 0 ? "-\\infty" : "+\\infty");
        infinity.append(button);
        return button;
      });
      const rows = document.createElement("div");
      rows.className = "lia-distribution-actions";
      const insert = this.toolButton("Zeile einfügen", () => {
        this.editor.changeDistributionListRow(true);
        this.resumeDistributionEditing();
      });
      const remove = this.toolButton("Zeile löschen", () => {
        this.editor.changeDistributionListRow(false);
        this.resumeDistributionEditing();
      });
      rows.append(insert, remove);
      const edit = this.toolButton("Parameter bearbeiten", () => {
        this.editor.setCursor(position(this.editor.root.items[0].fields[0]));
        this.resumeDistributionEditing();
      });
      controls.append(infinity, rows, edit);
      this.distributionControls = { selector, controls, variant, views, single, list, infinity, infinityButtons,
        rows, insert, remove, edit };
      return { selector, controls };
    }

    resumeDistributionEditing() {
      this.renderDisplay();
      this.display.focus({ preventScroll: true });
    }

    renderDistributionControls() {
      if (!this.distributionControls) return;
      const { selector, controls, variant, views, single, list, infinity, infinityButtons, rows, insert, remove, edit } =
        this.distributionControls;
      const active = this.editor.calculationMode === "distribution";
      selector.hidden = controls.hidden = !active;
      if (!active) return;

      const node = this.editor.root.items[0];
      const definition = distributionVariants[node.variant];
      const cursor = fieldInGrid(this.editor.cursor.row, node);
      const index = node.fields.indexOf(cursor);
      const field = distributionField(node, index);
      variant.value = node.variant;
      views.hidden = !definition.discrete;
      single.setAttribute("aria-pressed", String(!node.list));
      list.setAttribute("aria-pressed", String(node.list));
      infinity.hidden = node.variant !== "normalCumulative" || Boolean(this.editor.result);
      for (const button of infinityButtons) button.disabled = field !== "lower" && field !== "upper";
      rows.hidden = !node.list;
      insert.disabled = node.fields.length - definition.parameters.length >= distributionListLimit;
      remove.disabled = index < definition.parameters.length;
      edit.hidden = !this.editor.result?.distribution;
      const label = (distributionParameters[field]?.[1] ?? "Parametereingabe") + (field === "k" && node.list
        ? ", Zeile " + (index - definition.parameters.length + 1) : "");
      this.display.setAttribute("aria-description", label + ". Mit Return weiter oder berechnen.");
    }

    createSpreadsheetControls() {
      const controls = document.createElement("div");
      controls.className = "lia-spreadsheet";
      controls.hidden = true;

      const top = document.createElement("div");
      top.className = "lia-spreadsheet-tools";
      const address = document.createElement("output");
      address.className = "lia-spreadsheet-address";
      address.setAttribute("aria-label", "Aktive Zelle");

      const view = this.toolButton("Formeln", () => {
        this.editor.spreadsheet.showFormulas = !this.editor.spreadsheet.showFormulas;
        this.renderDisplay();
      });
      const automatic = this.toolButton("Automatisch", () => {
        const sheet = this.editor.spreadsheet;
        this.editor.commitSpreadsheetCell();
        sheet.automatic = !sheet.automatic;
        if (sheet.automatic) sheet.recalculate();
        this.renderDisplay();
      });
      const calculate = this.toolButton("Neu berechnen", () => {
        this.editor.commitSpreadsheetCell();
        this.editor.spreadsheet.recalculate();
        this.renderDisplay();
      });
      top.append(address, view, automatic, calculate);

      const scroll = document.createElement("div");
      scroll.className = "lia-spreadsheet-scroll";
      const table = document.createElement("table");
      table.setAttribute("aria-label", "Zellraster");
      scroll.append(table);

      const actions = document.createElement("div");
      actions.className = "lia-spreadsheet-tools";
      const edit = this.toolButton("Bearbeiten", () => {
        this.editor.beginSpreadsheetEdit(true);
        this.renderDisplay();
        this.calculatorFocusTarget().focus();
      });
      edit.setAttribute("aria-label", "Zelle bearbeiten");
      const copy = this.toolButton("Kopieren", () => this.spreadsheetClipboard("copy"));
      const cut = this.toolButton("Ausschneiden", () => this.spreadsheetClipboard("cut"));
      const paste = this.toolButton("Einfügen", () => this.spreadsheetClipboard("paste"));
      const remove = this.toolButton("Löschen", () => {
        const sheet = this.editor.spreadsheet;
        sheet.editing = false;
        sheet.setCells(new Map([[sheet.selected, null]]));
        this.editor.selectSpreadsheetCell(sheet.selected);
        this.renderDisplay();
        this.calculatorFocusTarget().focus({ preventScroll: true });
      });
      const fill = document.createElement("form");
      fill.className = "lia-spreadsheet-fill";
      fill.hidden = true;
      const toggleFill = this.toolButton("Füllen", () => {
        fill.hidden = !fill.hidden;
        toggleFill.setAttribute("aria-expanded", String(!fill.hidden));
        if (!fill.hidden) {
          this.editor.commitSpreadsheetCell();
          range.value = sheetAddress(this.editor.spreadsheet.selected);
          this.renderDisplay();
          range.focus();
          range.select();
        }
      });
      toggleFill.setAttribute("aria-expanded", "false");
      actions.append(edit, copy, cut, paste, remove, toggleFill);

      const range = document.createElement("input");
      range.setAttribute("aria-label", "Zielbereich");
      range.placeholder = "B2:B5";
      range.autocapitalize = "characters";
      range.spellcheck = false;
      const fillMessage = document.createElement("div");
      fillMessage.setAttribute("role", "status");
      const applyFill = values => {
        this.editor.commitSpreadsheetCell();
        const sheet = this.editor.spreadsheet;
        const issue = sheet.fill(range.value, values);
        fillMessage.textContent = issue;
        if (issue) {
          range.setAttribute("aria-invalid", "true");
          range.focus();
          return;
        }
        range.removeAttribute("aria-invalid");
        fill.hidden = true;
        toggleFill.setAttribute("aria-expanded", "false");
        this.editor.selectSpreadsheetCell(sheet.selected);
        this.renderDisplay();
        this.calculatorFocusTarget().focus({ preventScroll: true });
      };
      range.addEventListener("input", () => {
        fillMessage.textContent = "";
        range.removeAttribute("aria-invalid");
      });
      fill.addEventListener("submit", event => {
        event.preventDefault();
        event.stopPropagation();
        applyFill(false);
      });
      const fillFormula = this.toolButton("Formel füllen", () => applyFill(false));
      const fillValues = this.toolButton("Werte füllen", () => applyFill(true));
      fill.append(range, fillFormula, fillValues, fillMessage);

      const status = document.createElement("div");
      status.className = "lia-spreadsheet-status";
      status.setAttribute("role", "status");
      controls.append(top, scroll, actions, fill, status);
      this.spreadsheetControls = { controls, address, view, automatic, calculate, table, scroll,
        edit, copy, cut, paste, remove, toggleFill, status, cells: [] };
      return controls;
    }

    spreadsheetClipboard(action) {
      this.editor.commitSpreadsheetCell();
      const sheet = this.editor.spreadsheet;
      if (action === "paste") {
        sheet.paste();
        this.editor.selectSpreadsheetCell(sheet.selected);
      } else sheet.copy(action === "cut");
      this.renderDisplay();
      this.calculatorFocusTarget().focus({ preventScroll: true });
    }

    createSpreadsheetGrid(table, cells) {
      const header = table.createTHead().insertRow();
      const corner = document.createElement("th");
      header.append(corner);
      for (const column of spreadsheetColumns) {
        const heading = document.createElement("th");
        heading.scope = "col";
        renderMath(heading, sheetAddressTex(column));
        header.append(heading);
      }

      const body = table.createTBody();
      for (let row = 0; row < spreadsheetHeight; row++) {
        const line = body.insertRow();
        const heading = document.createElement("th");
        heading.scope = "row";
        renderMath(heading, String(row + 1));
        line.append(heading);
        for (let column = 0; column < spreadsheetWidth; column++) {
          const index = row * spreadsheetWidth + column;
          const name = sheetAddress(index);
          const button = this.toolButton("", () => {
            if (index !== this.editor.spreadsheet.selected) this.editor.selectSpreadsheetCell(index);
            this.renderDisplay();
            this.calculatorFocusTarget().focus({ preventScroll: true });
          });
          button.setAttribute("aria-label", name);
          button.dataset.cell = name;
          const value = document.createElement("span");
          value.id = this.panel.id + "-cell-" + name;
          button.setAttribute("aria-describedby", value.id);
          button.append(value);
          line.insertCell().append(button);
          cells.push({ button, value });
        }
      }
    }

    renderSpreadsheetControls() {
      const ui = this.spreadsheetControls;
      if (!ui) return;
      const { controls, address, view, automatic, calculate, table, scroll, cells, status } = ui;
      const sheet = this.editor.spreadsheet;
      this.panel?.toggleAttribute("data-sheet-editing", Boolean(sheet?.editing));
      controls.hidden = !sheet;
      if (!sheet) return;
      if (!cells.length) this.createSpreadsheetGrid(table, cells);

      const name = sheetAddress(sheet.selected);
      if (address.dataset.cell !== name) {
        address.dataset.cell = name;
        renderMath(address, sheetAddressTex(name));
      }
      view.setAttribute("aria-pressed", String(sheet.showFormulas));
      automatic.setAttribute("aria-pressed", String(sheet.automatic));
      automatic.textContent = sheet.automatic ? "Automatisch" : "Manuell";
      automatic.setAttribute("aria-label", "Automatische Neuberechnung");
      calculate.hidden = sheet.automatic;
      ui.edit.setAttribute("aria-pressed", String(sheet.editing));
      ui.copy.disabled = ui.cut.disabled = ui.remove.disabled = ui.toggleFill.disabled =
        !sheet.cells.has(sheet.selected) && !sheet.editing;
      ui.paste.disabled = !sheet.clipboard;
      this.display.setAttribute("aria-description", name + (sheet.editing
        ? " bearbeiten. Mit Return übernehmen." : ". Mit F2 bearbeiten oder direkt eingeben."));

      for (const [index, { button, value }] of cells.entries()) {
        const selected = index === sheet.selected;
        const row = sheet.cells.get(index);
        const result = sheet.results.get(index);
        const stale = sheet.stale.has(index);
        const issue = result?.issue?.message;
        const cut = sheet.clipboard?.cut && sheet.clipboard.index === index;
        button.tabIndex = selected && !sheet.editing ? 0 : -1;
        button.setAttribute("aria-current", String(selected));
        button.setAttribute("aria-invalid", String(Boolean(issue) && !stale));
        button.toggleAttribute("data-stale", stale);
        button.toggleAttribute("data-cut", Boolean(cut));
        button.title = [sheetAddress(index), stale ? "Neuberechnung ausstehend" : issue].filter(Boolean).join(" · ");

        let tex = "";
        if (row && sheet.showFormulas) tex = this.editor.render(false, row).tex;
        else if (result?.value !== undefined) {
          try {
            const formatted = formatValue(result.value, this.editor, position(row));
            tex = (formatted.rounded ? "\\approx " : "") + formatted.tex;
          } catch (issue) {
            if (!(issue instanceof FormulaError)) throw issue;
            tex = "\\text{Anzeigegrenze}";
          }
        } else if (issue && !stale) tex = "\\text{Fehler}";
        else if (stale) tex = "\\ldots";

        if (value.dataset.tex !== tex) {
          value.dataset.tex = tex;
          if (tex) renderMath(value, tex);
          else value.replaceChildren();
        }
      }
      const issue = sheet.results.get(sheet.selected)?.issue?.message;
      const message = sheet.stale.has(sheet.selected) ? "Neuberechnung ausstehend" :
        issue ?? (sheet.clipboard ? sheetAddress(sheet.clipboard.index) +
          (sheet.clipboard.cut ? " zum Verschieben ausgewählt" : " kopiert") :
          sheet.stale.size ? "Änderungen warten auf Neuberechnung" : "");
      if (status.textContent !== message) status.textContent = message;
      if (ui.selected !== sheet.selected) {
        ui.selected = sheet.selected;
        const bounds = cells[sheet.selected].button.getBoundingClientRect();
        const viewport = scroll.getBoundingClientRect();
        const corner = table.tHead.rows[0].cells[0].getBoundingClientRect();
        const right = viewport.left + scroll.clientWidth;
        const bottom = viewport.top + scroll.clientHeight;
        if (bounds.left < corner.right || bounds.width > right - corner.right) {
          scroll.scrollLeft += bounds.left - corner.right;
        } else if (bounds.right > right) scroll.scrollLeft += bounds.right - right;
        if (bounds.top < corner.bottom || bounds.height > bottom - corner.bottom) {
          scroll.scrollTop += bounds.top - corner.bottom;
        } else if (bounds.bottom > bottom) scroll.scrollTop += bounds.bottom - bottom;
      }
    }

    createValueTableControls() {
      const controls = document.createElement("div");
      controls.className = "lia-calculator-value-table";
      const type = document.createElement("select");
      type.setAttribute("aria-label", "Tabellentyp");
      for (const [value, label] of [["single", "Eine Funktion"], ["paired", "Zwei Funktionen"]]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        type.append(option);
      }
      type.addEventListener("change", () => {
        this.editor.configureValueTable(type.value === "paired");
        this.renderDisplay();
      });

      const scroll = document.createElement("div");
      scroll.className = "lia-calculator-value-table-scroll";
      scroll.setAttribute("role", "region");
      scroll.setAttribute("aria-label", "Wertetabellen-Ergebnis");
      scroll.tabIndex = 0;
      const table = document.createElement("table");
      table.setAttribute("aria-label", "Wertetabelle");
      scroll.append(table);

      const edit = this.toolButton("Eingabe bearbeiten", () => {
        this.editor.editValueTable();
        this.renderDisplay();
        this.resumeEditing();
      });
      controls.append(type, scroll, edit);
      this.valueTableControls = { controls, type, scroll, table, edit };
      return controls;
    }

    renderValueTableControls() {
      if (!this.valueTableControls) return;
      const { controls, type, scroll, table, edit } = this.valueTableControls;
      const active = this.editor.calculationMode === "table";
      controls.hidden = !active;
      if (!active) return;

      const node = this.editor.root.items[0];
      const result = this.editor.result?.valueTable;
      type.value = node.paired ? "paired" : "single";
      scroll.hidden = edit.hidden = !result;
      this.tape.hidden = this.formulaKeypad.hidden = this.numberKeypad.hidden = Boolean(result);
      if (!result) {
        const row = fieldInGrid(this.editor.cursor.row, node);
        const index = node.fields.indexOf(row);
        const field = valueTableFields(node.paired)[index];
        this.display.setAttribute("aria-description",
          (valueTableParameters[field]?.[1] ?? "Tabelleneingabe") + ". Mit Return weiter oder Tabelle erzeugen.");
        return;
      }

      const settings = this.editor;
      const appearance = [settings.mode, settings.notation, settings.digits, settings.resultMode, settings.angleUnit].join(",");
      if (this.renderedValueTable === result && this.valueTableAppearance === appearance) return;
      const previousScroll = this.renderedValueTable === result ? scroll.scrollTop : 0;
      const head = document.createElement("thead");
      const heading = head.insertRow();
      for (const tex of result.paired ? ["x", "f(x)", "g(x)"] : ["x", "f(x)"]) {
        const label = document.createElement("th");
        label.scope = "col";
        renderMath(label, tex);
        heading.append(label);
      }
      const body = document.createElement("tbody");
      for (const values of result.rows) {
        const row = body.insertRow();
        for (const entry of values) {
          const cell = row.insertCell();
          const contents = document.createElement("span");
          cell.append(contents);
          let error = entry.error;
          if (!error) {
            try {
              const display = entry.rounded ? { ...settings, resultMode: "decimal" } : settings;
              const { tex, rounded } = formatValue(entry.value, display, settings.cursor);
              renderMath(contents, (entry.rounded || rounded ? "\\approx " : "") + tex);
            } catch (issue) {
              if (!(issue instanceof FormulaError)) throw issue;
              error = issue.message;
            }
          }
          if (error) {
            cell.classList.add("lia-value-table-error");
            contents.textContent = error;
            cell.title = error;
          }
        }
      }
      table.replaceChildren(head, body);
      scroll.scrollTop = previousScroll;
      this.renderedValueTable = result;
      this.valueTableAppearance = appearance;
    }

    createStatisticsControls() {
      const controls = document.createElement("div");
      controls.className = "lia-calculator-statistics";
      const toolbar = document.createElement("div");
      toolbar.className = "lia-statistic-actions lia-statistic-toolbar";
      const kind = document.createElement("select");
      kind.setAttribute("aria-label", "Statistiktyp");
      for (const [value, label] of [["single", "Eine Variable"], ["paired", "Zwei Variablen"]]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        kind.append(option);
      }
      const refresh = (edit = false) => {
        this.renderDisplay();
        if (edit && this.editor.canEditStatistics()) this.display.focus({ preventScroll: true });
      };
      kind.addEventListener("change", () => {
        this.editor.configureStatistics(kind.value);
        refresh();
      });
      const frequencies = this.toolButton("Häufigkeit", () => {
        this.editor.toggleStatisticFrequencies();
        refresh(true);
      });
      toolbar.append(kind, frequencies);

      const navigation = document.createElement("div");
      navigation.className = "lia-statistic-actions lia-statistic-views";
      const viewButtons = new Map();
      for (const [view, label] of [["data", "Daten"], ["summary", "Kennzahlen"], ["regression", "Regression"]]) {
        const button = this.toolButton(label, () => {
          this.editor.showStatistics(view);
          refresh(true);
        });
        viewButtons.set(view, button);
        navigation.append(button);
      }

      const scroller = document.createElement("div");
      scroller.className = "lia-statistic-table-scroll";
      scroller.setAttribute("role", "region");
      scroller.setAttribute("aria-label", "Statistik-Datenbereich");
      scroller.tabIndex = 0;
      const table = document.createElement("table");
      table.setAttribute("aria-label", "Statistikdaten");
      scroller.append(table);

      const rows = document.createElement("div");
      rows.className = "lia-statistic-actions";
      const add = this.toolButton("Zeile einfügen", () => {
        this.editor.addStatisticRow();
        refresh(true);
      });
      const remove = this.toolButton("Zeile löschen", () => {
        this.editor.deleteStatisticRow();
        refresh(true);
      });
      rows.append(add, remove);

      const model = document.createElement("select");
      model.className = "lia-statistic-model";
      model.setAttribute("aria-label", "Regressionsmodell");
      for (const [value, { name }] of Object.entries(regressionModels)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = name;
        model.append(option);
      }
      model.addEventListener("change", () => {
        this.editor.configureStatisticModel(model.value);
        refresh();
      });

      const results = document.createElement("div");
      results.className = "lia-statistic-results";
      results.setAttribute("role", "region");
      results.setAttribute("aria-label", "Statistikergebnisse");
      results.tabIndex = 0;

      const forecasting = document.createElement("div");
      forecasting.className = "lia-statistic-actions";
      const directions = new Map();
      for (const [direction, label, tex] of [
        ["x", "y aus x schätzen", "\\hat y(x)"], ["y", "x aus y schätzen", "\\hat x(y)"],
      ]) {
        const button = this.toolButton("", () => {
          this.editor.configureStatisticForecast(direction);
          refresh(true);
        });
        button.setAttribute("aria-label", label);
        renderMath(button, tex, label);
        directions.set(direction, button);
        forecasting.append(button);
      }
      const forecast = document.createElement("output");
      forecast.className = "lia-statistic-forecast";
      forecast.setAttribute("aria-label", "Schätzwert");
      controls.append(toolbar, navigation, scroller, rows, model, results, forecasting, forecast);
      this.statisticsControls = { controls, kind, frequencies, viewButtons, scroller, table, rows,
        model, results, forecast, forecasting, directions };
      return controls;
    }

    renderStatisticsTable(draft) {
      const { table, scroller } = this.statisticsControls;
      const columns = visibleStatisticColumns(draft);
      const layout = columns.join(",");
      let cache = this.statisticTableCache;
      if (!cache || cache.layout !== layout) {
        const head = document.createElement("thead");
        const headings = head.insertRow();
        headings.append(document.createElement("th"));
        for (const column of columns) {
          const label = document.createElement("th");
          label.scope = "col";
          renderMath(label, column === 2 ? "\\mathrm{Freq}" : statisticColumns[column]);
          headings.append(label);
        }
        const body = document.createElement("tbody");
        table.replaceChildren(head, body);
        cache = this.statisticTableCache = { layout, body, rows: [], entries: new Map() };
      }
      if (cache.rows.length !== draft.rows.length || cache.rows.some((row, i) => row !== draft.rows[i])) {
        const entries = new Map();
        for (const [index, cells] of draft.rows.entries()) {
          let entry = cache.entries.get(cells);
          if (!entry) {
            const row = document.createElement("tr");
            const label = document.createElement("th");
            label.scope = "row";
            row.append(label);
            const buttons = columns.map(column => {
              const button = this.toolButton("", () => {
                const index = this.editor.statisticDraft().rows.indexOf(cells);
                this.editor.selectStatisticCell(index, column);
                this.renderDisplay();
                this.display.focus({ preventScroll: true });
              });
              button.dataset.column = statisticColumns[column];
              row.insertCell().append(button);
              return button;
            });
            entry = { row, label, buttons };
          }
          entry.label.textContent = String(index + 1);
          for (const button of entry.buttons) button.dataset.row = String(index + 1);
          entries.set(cells, entry);
        }
        cache.body.replaceChildren(...[...entries.values()].map(({ row }) => row));
        cache.rows = draft.rows.slice();
        cache.entries = entries;
        cache.active = null;
      }

      let active;
      for (const [i, cells] of draft.rows.entries()) {
        const started = columns.some(column => cells[column].row.items.length);
        for (const [j, column] of columns.entries()) {
          const cell = cells[column], button = cache.entries.get(cells).buttons[j];
          const selected = i === draft.selectedRow && column === draft.selectedColumn;
          const missing = started && column !== 2 && !cell.row.items.length;
          const invalid = Boolean(cell.issue || missing || cell === draft.fitCell);
          const label = (column === 2 ? "Häufigkeit" : statisticColumns[column]) + ", Zeile " + (i + 1);
          button.setAttribute("aria-label", label + (invalid ? ", Eingabe prüfen" : ""));
          button.setAttribute("aria-current", String(selected));
          button.setAttribute("aria-invalid", String(invalid));
          button.tabIndex = selected ? 0 : -1;
          if (selected) active = button;
          let tex = this.editor.render(false, cell.row).tex;
          if (cell.value !== undefined) {
            const value = formatValue(cell.value, this.editor, position(cell.row));
            tex = (value.rounded ? "\\approx " : "") + value.tex;
          } else if (column === 2 && started && !cell.row.items.length) {
            tex = "1";
          }
          if (button.dataset.tex !== tex) {
            renderMath(button, tex);
            button.dataset.tex = tex;
          }
        }
      }

      if (active && cache.active !== active) {
        cache.active = active;
        const bounds = active.getBoundingClientRect();
        const viewport = scroller.getBoundingClientRect();
        const top = table.tHead.getBoundingClientRect().bottom;
        if (bounds.top < top) scroller.scrollTop += bounds.top - top;
        if (bounds.bottom > viewport.bottom) scroller.scrollTop += bounds.bottom - viewport.bottom;
        const left = viewport.left + scroller.clientLeft;
        const right = left + scroller.clientWidth;
        if (bounds.left < left || bounds.width > scroller.clientWidth) {
          scroller.scrollLeft += bounds.left - left;
        } else if (bounds.right > right) {
          scroller.scrollLeft += bounds.right - right;
        }
      }
    }

    statisticResultTex(label, value, rounded = false) {
      if (value === null) return label + "\\colon\\ \\text{undefiniert}";
      const settings = rounded ? { ...this.editor, resultMode: "decimal" } : this.editor;
      const part = formatEquationRoot(value, settings, this.editor.cursor, rounded);
      return label + (rounded || part.rounded ? "\\approx " : "=") + part.tex;
    }

    renderStatisticResults(draft) {
      const { results, forecast } = this.statisticsControls;
      const appearance = [this.editor.mode, this.editor.notation, this.editor.digits, this.editor.resultMode].join(",");
      let metrics = [], error, formula;
      if (draft.view === "summary") {
        metrics = draft.metrics ?? [];
      } else {
        const fit = draft.fit;
        formula = regressionModels[draft.model].tex;
        error = draft.fitError;
        if (fit) {
          metrics = [["a", fit.a, fit.isApproximate], ["b", fit.b, fit.isApproximate]];
          if (fit.c) metrics.push(["c", fit.c, fit.isApproximate]);
          else metrics.push(["r", fit.correlation, fit.isApproximate]);
        }
      }
      const key = [draft.view, draft.metrics, draft.model, draft.fit, error, appearance];
      const previous = this.statisticResultKey;
      if (!previous || key.some((part, i) => part !== previous[i])) {
        this.statisticResultKey = key;
        const items = metrics.map(([label, value, rounded]) => {
          const item = document.createElement("span");
          renderMath(item, this.statisticResultTex(label, value, rounded));
          return item;
        });
        if (formula) {
          const heading = document.createElement("span");
          renderMath(heading, formula);
          items.unshift(heading);
        }
        if (error) {
          const issue = document.createElement("span");
          issue.setAttribute("role", "status");
          issue.textContent = error;
          items.push(issue);
        }
        results.replaceChildren(...items);
        results.scrollTo(0, 0);
      }

      const estimate = draft.view === "regression" ? draft.forecast : null;
      forecast.hidden = !estimate;
      if (estimate) {
        const label = draft.direction === "x" ? "\\hat y" : "\\hat x";
        const tex = estimate.values.map((value, i) =>
          this.statisticResultTex(label + (estimate.values.length > 1 ? "_{" + (i + 1) + "}" : ""),
            value, estimate.approximateResult)).join("\\qquad ");
        if (forecast.dataset.tex !== tex) renderMath(forecast, tex);
        forecast.dataset.tex = tex;
      }
    }

    renderStatisticsControls() {
      if (!this.statisticsControls) return;
      const { controls, kind, frequencies, viewButtons, scroller, rows, model, results, forecasting, directions,
        forecast } = this.statisticsControls;
      const active = this.editor.calculationMode === "statistics";
      controls.hidden = !active;
      this.tape.hidden = active && !this.editor.canEditStatistics();
      this.formulaKeypad.hidden = this.numberKeypad.hidden = this.tape.hidden;
      if (!active) return;

      const draft = this.editor.statisticDraft();
      const dataView = draft.view === "data";
      const regression = draft.view === "regression";
      kind.value = this.editor.statistics.kind;
      frequencies.setAttribute("aria-pressed", String(draft.frequencies));
      for (const [view, button] of viewButtons) {
        button.hidden = view === "regression" && !draft.paired;
        button.setAttribute("aria-pressed", String(view === draft.view));
      }
      scroller.hidden = rows.hidden = !dataView;
      results.hidden = dataView;
      model.hidden = !regression;
      model.value = draft.model;
      forecasting.hidden = !regression || !draft.fit;
      for (const [value, button] of directions) button.setAttribute("aria-pressed", String(value === draft.direction));
      if (dataView) {
        forecast.hidden = true;
        this.renderStatisticsTable(draft);
        const column = draft.selectedColumn === 2 ? "Häufigkeit" : statisticColumns[draft.selectedColumn];
        this.display.setAttribute("aria-description", column + ", Zeile " + (draft.selectedRow + 1) + ". Mit Return weiter.");
      } else {
        this.renderStatisticResults(draft);
        if (regression) this.display.setAttribute("aria-description", "Vorgabe für " + draft.direction + ". Mit Return schätzen.");
      }
    }

    createComparisonControls() {
      const controls = document.createElement("div");
      controls.className = "lia-calculator-check-controls";
      const comparisons = document.createElement("div");
      comparisons.className = "lia-calculator-check-operators";
      comparisons.setAttribute("role", "group");
      comparisons.setAttribute("aria-label", "Vergleichszeichen");
      for (const [operator, { label, tex }] of Object.entries(comparisonOperators)) {
        const button = this.toolButton("", () => {
          this.updateDisplay("compare:" + operator);
          this.display.focus({ preventScroll: true });
        });
        button.setAttribute("aria-label", label);
        button.title = label;
        renderMath(button, tex, operator);
        comparisons.append(button);
      }
      const rightTerm = this.toolButton("Rechte Seite übernehmen", () => {
        this.editor.useRightTerm();
        this.renderDisplay();
        this.resumeEditing();
      });
      controls.append(comparisons, rightTerm);
      this.comparisonControls = { controls, rightTerm };
      return controls;
    }

    renderComparisonControls() {
      if (!this.comparisonControls) return;
      const { controls, rightTerm } = this.comparisonControls;
      controls.hidden = this.editor.calculationMode !== "check";
      if (controls.hidden) return;
      rightTerm.hidden = !this.editor.result?.check;

      const node = this.editor.root.items[0];
      const index = node.fields.indexOf(fieldInGrid(this.editor.cursor.row, node));
      this.display.setAttribute("aria-description",
        "Term " + (index + 1) + " von " + node.fields.length + ". Mit Return prüfen.");
    }

    cycleSetting(name) {
      const previous = this.editor[name];
      const digits = this.editor.digits;
      if (name === "digits") {
        const minimum = this.editor.notation === "fix" ? 0 : 1;
        this.editor.digits = this.editor.digits >= 15 ? minimum : this.editor.digits + 1;
      } else {
        const options = displaySettings[name][1];
        const index = options.findIndex(([value]) => value === this.editor[name]);
        this.editor[name] = options[(index + 1) % options.length][0];
        if (name === "notation" && this.editor.notation !== "fix" && this.editor.digits === 0) this.editor.digits = 1;
      }
      try {
        this.editor.resultTex();
        this.editor.render();
        const sheet = this.editor.spreadsheet;
        if (sheet && ["angleUnit", "notation", "digits"].includes(name)) {
          if (sheet.automatic) sheet.recalculate();
          else sheet.stale = new Set(sheet.cells.keys());
        }
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        this.editor[name] = previous;
        this.editor.digits = digits;
        this.editor.issue = issue;
      }
      this.renderDisplay();
    }

    renderSettings() {
      this.renderEquationControls();
      this.renderComparisonControls();
      this.renderStatisticsControls();
      this.renderDistributionControls();
      this.renderValueTableControls();
      this.renderSpreadsheetControls();
      const { calculationMode } = this.editor;
      const baseMode = calculationMode === "base";
      const gridMode = calculationMode === "vector" || calculationMode === "matrix";
      const algebra = calculationMode === "algebra";
      if (this.algebraButton) {
        this.algebraButton.hidden = !algebra && calculationMode !== "real";
        this.algebraButton.textContent = algebra ? "Vektor/Matrix" : "Skalar";
        this.algebraButton.setAttribute("aria-pressed", String(algebra));
        this.modeIndicator.hidden = algebra;
      }
      for (const [radix, button] of this.radixButtons) {
        button.hidden = !baseMode;
        button.setAttribute("aria-pressed", String(this.editor.radix === radix));
      }
      if (this.shiftButton) this.shiftButton.hidden = !hasShiftKey(calculationMode);
      if (this.nextFieldButton) {
        this.nextFieldButton.hidden = !gridMode;
        const label = calculationMode === "matrix" ? "Nächste Matrixzelle" : "Nächstes Vektorfeld";
        this.nextFieldButton.setAttribute("aria-label", label);
        this.nextFieldButton.title = label;
      }
      if (baseMode) {
        const allowHex = this.editor.digitRadix() === 16;
        for (const button of this.formulaKeypad.querySelectorAll("[data-hex-digit]")) button.disabled = !allowHex;
      }
      for (const [name, button] of this.settingButtons) {
        const value = String(this.editor[name]);
        button.hidden = baseMode || (name === "digits" && this.editor.notation === "norm") ||
          (name === "complexForm" && calculationMode !== "complex") ||
          (name.startsWith("matrix") && !supportsCalculationMode(calculationMode, "matrix"));
        if (button.dataset.value === value) continue;
        button.dataset.value = value;
        const [label, options] = displaySettings[name];
        const [, text = value, accessible = text] = options?.find(([id]) => id === value) ?? [];
        button.setAttribute("aria-label", name.startsWith("matrix") ? accessible : label + " " + accessible);
        renderMath(button, "\\textsf{" + text + "}", text);
      }
    }

    createKeypad(keyList, className, name) {
      const { calculationMode, profile } = this.editor;
      const keypad = document.createElement("div");
      keypad.className = className;
      keypad.setAttribute("role", "group");
      keypad.setAttribute("aria-label", name);
      for (const [value, label = value, accessibleName] of keyList) {
        const button = document.createElement("button");
        button.className = "lia-calculator-key";
        button.type = "button";
        button.dataset.key = value;
        if (value === "delete") {
          button.innerHTML = backspaceIcon;
        } else if (value === "transfer") {
          const icon = document.createElement("span");
          icon.className = "lia-calculator-transfer-icon";
          icon.setAttribute("aria-hidden", "true");
          for (let corner = 0; corner < 4; corner++) icon.append(document.createElement("span"));
          button.append(icon);
          button.setAttribute("aria-pressed", "false");
          button.title = accessibleName;
        } else if (value === "clear" || value === "=") {
          button.textContent = label;
        } else {
          renderMath(button, texSymbols[value] ?? label, label);
        }
        if (/^[A-F]$/.test(value)) button.dataset.hexDigit = "";
        const formula = value.startsWith("fn:") ? functions.get(value.slice(3)) : null;
        button.setAttribute("aria-label", accessibleName ?? formula?.label ?? label);
        const secondary = secondaryKey(value, calculationMode, profile);
        if (secondary) this.addShiftLegend(button, secondary);
        keypad.append(button);
      }
      keypad.addEventListener("click", event => {
        const button = event.target.closest(".lia-calculator-key");
        if (!button) return;

        const key = button.dataset.key;
        if (key === "transfer") {
          this.toggleTransfer(button, event.detail === 0);
          return;
        }
        const assignment = this.shiftAssignments.get(button);
        this.updateDisplay(assignment && this.consumeShift(event) ? assignment.command : key);
        if (event.detail > 0 || this.editor.result?.valueTable) this.calculatorFocusTarget().focus({ preventScroll: true });
      });
      return keypad;
    }

    toggleTransfer(button, keyboard) {
      if (pendingTransfer?.calculator === this) {
        this.clearTransfer();
        return;
      }
      pendingTransfer?.calculator.clearTransfer();
      if (!this.editor.lastResult) {
        this.transferMessage = "Berechne zuerst ein Ergebnis.";
        this.renderMessage();
        return;
      }
      pendingTransfer = { calculator: this, button, text: resultInputText(this.editor.lastResult, this.editor) };
      button.setAttribute("aria-pressed", "true");
      this.transferCancel.hidden = false;
      this.panel.classList.add("lia-calculator-transfer-active");
      this.transferMessage = "Wähle das Eingabefeld für das Ergebnis.";
      this.renderMessage();
      this.layout();
      if (keyboard) this.launcher.focus({ preventScroll: true });
    }

    cancelTransferSelection() {
      const button = pendingTransfer?.button;
      const focusInside = this.panel.contains(document.activeElement);
      this.clearTransfer();
      if (focusInside) button?.focus({ preventScroll: true });
    }

    clearTransfer(message = "") {
      if (pendingTransfer?.calculator === this) {
        pendingTransfer.button.setAttribute("aria-pressed", "false");
        pendingTransfer = undefined;
        this.panel.classList.remove("lia-calculator-transfer-active");
        this.transferCancel.hidden = true;
        this.layout();
      }
      if (!this.transferMessage && !message) return;
      this.transferMessage = message;
      this.renderMessage();
    }

    fillCourseField(field) {
      const courseContent = this.launcher.closest("main");
      if (!courseContent?.contains(field) || field.closest("[hidden], [inert]") ||
          field.readOnly || field.matches(":disabled") ||
          (field instanceof HTMLInputElement && !["text", "search", "number"].includes(field.type))) return false;

      let value = pendingTransfer.text;
      if (field.type === "number") {
        value = value.replace(",", ".");
        if (!/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value) || !Number.isFinite(Number(value))) {
          this.transferMessage = "Dieses Eingabefeld benötigt eine Dezimalzahl.";
          this.renderMessage();
          return true;
        }
      }
      if (field.maxLength >= 0 && value.length > field.maxLength) {
        this.transferMessage = "Das Ergebnis ist für dieses Eingabefeld zu lang.";
        this.renderMessage();
        return true;
      }
      field.value = value;
      if ((window.visualViewport?.width ?? window.innerWidth) < 600) this.minimize();
      else this.clearTransfer("Ergebnis übernommen.");
      field.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
      return true;
    }

    renderMessage() {
      const message = this.transferMessage || this.editor.issue?.message || "";
      this.message.textContent = message;
      this.message.hidden = !message;
    }

    addShiftLegend(button, [command, tex, label]) {
      const name = label ?? functions.get(command.slice(3))?.label ?? command;
      const primary = document.createElement("span");
      primary.className = "lia-calculator-shift-primary";
      primary.setAttribute("aria-hidden", "true");
      primary.append(...button.childNodes);

      const legend = document.createElement("span");
      legend.className = "lia-calculator-shift-legend";
      legend.setAttribute("aria-hidden", "true");
      renderMath(legend, tex);
      button.append(primary, legend);
      button.classList.add("lia-calculator-has-shift");
      this.shiftAssignments.set(button, { command, primary: button.getAttribute("aria-label"), secondary: name });
      button.setAttribute("aria-description", "Zweitbelegung " + name);
    }

    renderShift() {
      const active = Boolean(this.shiftHeld || this.shiftLatched);
      this.panel.classList.toggle("lia-calculator-shift-active", active);
      this.shiftButton.setAttribute("aria-pressed", String(active));
      for (const [button, names] of this.shiftAssignments) {
        button.setAttribute("aria-label", active ? names.secondary : names.primary);
        if (active) button.removeAttribute("aria-description");
        else button.setAttribute("aria-description", "Zweitbelegung " + names.secondary);
      }
    }

    setShiftHeld(held) {
      if (!this.shiftButton || this.shiftButton.hidden || this.shiftHeld === held) return;
      this.shiftHeld = held;
      this.renderShift();
    }

    consumeShift(event) {
      const shifted = this.shiftLatched || this.shiftHeld || event.shiftKey;
      if (this.shiftLatched) {
        this.shiftLatched = false;
        this.renderShift();
      }
      return shifted;
    }

    toolButton(label, action) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "lia-calculator-tool";
      button.textContent = label;
      button.addEventListener("click", action);
      return button;
    }

    toggleFunctionsMenu() {
      if (!this.scienceDrawer.hidden) {
        this.resumeEditing();
        return;
      }

      const height = this.panel.getBoundingClientRect().height;
      this.panel.style.setProperty("--lia-calculator-menu-height", height + "px");
      this.panel.classList.add("lia-calculator-menu-open");
      this.panel.scrollTop = 0;
      this.controls.inert = true;
      this.functionsButton.textContent = "×";
      this.functionsButton.setAttribute("aria-label", "Funktionsmenü schließen");
      this.functionsButton.title = "Funktionsmenü schließen";
      this.functionsButton.setAttribute("aria-expanded", "true");
      this.scienceDrawer.hidden = false;
      this.renderFunctionsMenu();
      this.layout();
    }

    renderFunctionsMenu() {
      if (this.editor.profile === "grundlagen") {
        this.scienceDrawer.replaceChildren(this.overlayActions());
      } else {
        this.scienceDrawer.replaceChildren(this.createFunctionsMenu());
        this.fitMenuMath();
        document.fonts?.ready.then(() => this.fitMenuMath());
      }
      this.scienceDrawer.querySelector("select, button").focus({ preventScroll: true });
    }

    fitMenuMath() {
      if (!this.panel.open || !this.scienceDrawer || this.scienceDrawer.hidden) return;
      const formulas = [];
      for (const preview of this.scienceDrawer.querySelectorAll(".lia-calculator-menu-math")) {
        const math = preview.querySelector(".katex");
        if (!math) continue;
        math.style.removeProperty("font-size");
        formulas.push({ preview, math });
      }
      const sizes = formulas.map(({ preview, math }) => (preview.clientWidth - 1) / math.getBoundingClientRect().width);
      formulas.forEach(({ math }, index) => {
        if (sizes[index] > 0 && sizes[index] < 1) math.style.fontSize = sizes[index] * 100 + "%";
      });
    }

    closeFunctionsMenu() {
      if (!this.scienceDrawer || this.scienceDrawer.hidden) return;
      this.functionsButton.textContent = "☰";
      this.functionsButton.setAttribute("aria-label", this.editor.profile === "grundlagen" ? "Rechnerhilfe öffnen" : "Funktionsmenü");
      this.functionsButton.title = this.functionsButton.getAttribute("aria-label");
      this.functionsButton.setAttribute("aria-expanded", "false");
      this.controls.inert = false;
      this.panel.classList.remove("lia-calculator-menu-open");
      this.panel.style.removeProperty("--lia-calculator-menu-height");
      this.scienceDrawer.hidden = true;
      this.scienceDrawer.replaceChildren();
      this.menuFeedback = null;
    }

    reportMenuAction(message = "") {
      this.menuFeedback.textContent = this.editor.issue?.message ?? message;
    }

    calculatorFocusTarget() {
      const sheet = this.editor.spreadsheet;
      if (sheet && !sheet.editing) return this.spreadsheetControls.cells[sheet.selected].button;
      return this.editor.result?.valueTable ? this.valueTableControls.scroll : this.display;
    }

    resumeEditing() {
      this.closeFunctionsMenu();
      const target = this.calculatorFocusTarget();
      target.focus({ preventScroll: true });
      target.scrollIntoView({ block: "nearest", inline: "nearest" });
    }

    overlayActions() {
      const actions = document.createElement("div");
      actions.className = "lia-calculator-overlay-actions";
      actions.append(
        this.toolButton("Hilfe", () => this.openHelp()),
        this.toolButton("Rechenstand teilen", () => this.openShare()),
      );
      return actions;
    }

    openHelp() {
      const body = this.overlayPage("Hilfe");
      const profile = this.editor.profile;
      const mode = document.createElement("select");
      mode.setAttribute("aria-label", "Rechenmodus in der Hilfe");
      for (const [id, label] of Object.entries(calculationModes)) {
        if (profile === "grundlagen" && id !== "real") continue;
        mode.add(new Option(label, id));
      }
      mode.value = this.editor.calculationMode;
      mode.hidden = profile === "grundlagen";
      const topic = document.createElement("select");
      topic.setAttribute("aria-label", "Hilfethema");
      const list = document.createElement("div");
      list.className = "lia-calculator-help-list";

      const addEntry = (name, route, tex, limits, error, keyTex) => {
        const card = document.createElement("article");
        const title = document.createElement("h3");
        title.textContent = name;
        if (keyTex) {
          const key = document.createElement("span");
          key.className = "lia-calculator-help-key";
          key.setAttribute("aria-hidden", "true");
          renderMath(key, keyTex);
          title.append(key);
        }
        const example = document.createElement("div");
        example.className = "lia-share-math";
        renderMath(example, tex);
        const description = document.createElement("p");
        description.textContent = route;
        const range = document.createElement("p");
        range.textContent = [limits, error].filter(Boolean).join(" ");
        card.append(title, example, description, range);
        list.append(card);
      };

      const topics = new Map();
      const showTopic = () => {
        list.replaceChildren();
        const example = topics.get(topic.value);
        if (!example) return;
        for (const args of example) addEntry(...args);
      };
      const showMode = () => {
        const current = mode.value;
        topics.clear();
        topics.set("Bedienung", modeExamples[current]
          .filter(([, , , , restriction]) => !restriction || restriction === profile)
          .map(entry => entry.slice(0, 4)));
        const keyRoutes = functionKeyRoutes(current, profile);
        for (const command of functions.values()) {
          if (!canUseKey("fn:" + command.id, profile, current)) continue;
          if (!topics.has(command.group)) topics.set(command.group, []);
          const [example, limits, error] = helpExampleFor(command);
          const keyboard = [...keyboardKeys].find(([, key]) => key === "fn:" + command.id)?.[0];
          const keyRoute = keyRoutes.get("fn:" + command.id);
          const route = helpRoute(command, keyRoute) + (keyboard ? " Tastatur: " + keyboard + "." : "");
          const keyTex = keyRoute?.tex ?? command.tex(command.slots.map(() => "\\Box"), false);
          topics.get(command.group).push([command.label, route, example, limits, error, keyTex]);
        }
        topic.replaceChildren(...[...topics.keys()].map(name => new Option(name, name)));
        topic.hidden = topics.size === 1;
        showTopic();
      };
      mode.addEventListener("change", showMode);
      topic.addEventListener("change", showTopic);
      body.append(mode, topic, list);
      showMode();
    }

    overlayPage(label) {
      const content = document.createElement("div");
      content.className = "lia-calculator-function-menu";
      const back = this.toolButton("Zurück zum Menü", () => this.renderFunctionsMenu());
      const body = document.createElement("div");
      body.className = "lia-calculator-science-list lia-calculator-overlay-page";
      body.setAttribute("role", "region");
      body.setAttribute("aria-label", label);
      content.append(back, body);
      this.scienceDrawer.replaceChildren(content);
      back.focus({ preventScroll: true });
      return body;
    }

    shareSelection() {
      const { editor } = this;
      const sheet = editor.spreadsheet;
      if (sheet) {
        const row = sheet.cells.get(sheet.selected);
        if (!row) return {};
        const value = !sheet.stale.has(sheet.selected) && sheet.results.get(sheet.selected)?.value;
        const term = sheetAddressTex(sheetAddress(sheet.selected)) + "=" + editor.render(false, row).tex;
        const number = packSharedNumber(value);
        return { term, result: number ? ["value", number] : value ? ["tex", sharedNumberTex(value, editor)] : undefined };
      }
      if (editor.calculationMode === "statistics") {
        const summaries = this.statisticsControls.results;
        if (!summaries.hidden) {
          const values = [...summaries.querySelectorAll("annotation")].map(item => item.textContent);
          return { result: values.length ? ["tex", "\\begin{gathered}" + values.join("\\\\") + "\\end{gathered}"] : undefined };
        }
      }
      const term = editor.root.items.length && !editor.issue ? editor.render().tex : undefined;
      if (!editor.result) return { term };
      const value = packSharedNumber(editor.result);
      if (value) return { term, result: ["value", value] };
      if (editor.result.valueTable) {
        const { paired, rows } = editor.result.valueTable;
        const headers = paired ? "x&f(x)&g(x)" : "x&f(x)";
        const lines = rows.map(row => row.map(cell => cell.error ? "\\text{Fehler}" :
          sharedNumberTex(cell.value, editor)).join("&"));
        const tex = "\\begin{array}{" + (paired ? "rrr" : "rr") + "}" + [headers, ...lines].join("\\\\") + "\\end{array}";
        return { term, result: ["tex", tex] };
      }
      const shown = editor.resultTex();
      const exact = editor.resultTex.call({ ...editor, ...sharedSettings(editor), resultMode: "fraction", notation: "norm", mode: "natural" });
      return { term, result: exact === shown || exact.includes("\\approx") ? ["tex", shown] : ["tex", shown, exact] };
    }

    openShare() {
      const body = this.overlayPage("Rechenstand teilen");
      const source = this.shareSelection();
      const options = document.createElement("fieldset");
      const choice = document.createElement("legend");
      choice.textContent = "Freigabe auswählen";
      options.append(choice);
      const selections = new Map();
      for (const [part, label] of [["term", "Term"], ["result", "Ergebnis"]]) {
        const option = document.createElement("label");
        const box = document.createElement("input");
        box.type = "checkbox";
        box.disabled = !source[part];
        option.append(box, " " + label);
        options.append(option);
        selections.set(part, box);
      }
      const preview = document.createElement("div");
      preview.className = "lia-share-preview";
      preview.setAttribute("role", "region");
      preview.setAttribute("aria-label", "Freigabevorschau");
      const status = document.createElement("p");
      status.className = "lia-share-feedback";
      status.setAttribute("role", "status");
      const published = document.createElement("div");
      published.className = "lia-share-links";
      let snapshot;

      const generate = this.toolButton("Freigabelink erzeugen", () => {
        published.replaceChildren();
        try {
          if (!assetUrl) throw new Error("Die Ergebnisansicht ist über diesen Kurskopf nicht erreichbar.");
          const link = new URL("ergebnis.html", assetUrl);
          link.hash = "v1=" + encodeSharedState(snapshot);
          if (link.href.length > sharedLinkLimit) throw new Error(sharedResultTooLarge);
          const input = document.createElement("input");
          input.readOnly = true;
          input.value = link.href;
          input.setAttribute("aria-label", "Freigabelink");
          input.addEventListener("focus", () => input.select());
          const open = this.referenceLink("Ergebnisansicht öffnen", link.href);
          const copy = this.toolButton("Link kopieren", async () => {
            try {
              await navigator.clipboard.writeText(input.value);
              status.textContent = "Link kopiert.";
            } catch {
              input.focus();
              input.select();
              status.textContent = "Kopiere den markierten Link.";
            }
          });
          published.append(input, copy, open);
          status.textContent = "";
        } catch (error) {
          status.textContent = error.message;
        }
      });

      const update = () => {
        published.replaceChildren();
        preview.replaceChildren();
        generate.disabled = true;
        snapshot = { v: 1, mode: this.editor.calculationMode, settings: sharedSettings(this.editor) };
        for (const [name, box] of selections) if (box.checked) snapshot[name] = source[name];
        if (!snapshot.term && !snapshot.result) {
          status.textContent = source.term || source.result ? "Wähle Term oder Ergebnis für die Vorschau." :
            "Berechne zuerst einen Term oder wähle eine Zelle mit einem berechneten Wert.";
          return;
        }
        try {
          if (JSON.stringify(snapshot).length > sharedLinkLimit) throw new Error(sharedResultTooLarge);
          renderSharedState(preview, snapshot);
          status.textContent = "";
          generate.disabled = false;
        } catch {
          status.textContent = sharedResultTooLarge;
        }
      };

      options.addEventListener("change", update);
      body.append(options, preview, generate, status, published);
      update();
    }

    createFunctionsMenu() {
      const content = document.createElement("div");
      content.className = "lia-calculator-function-menu";
      const mode = document.createElement("select");
      mode.setAttribute("aria-label", "Rechenmodus");
      for (const [value, label] of Object.entries(calculationModes)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        mode.append(option);
      }
      mode.value = this.editor.calculationMode;
      mode.addEventListener("change", () => this.switchCalculationMode(mode.value));
      content.append(mode, this.overlayActions());

      const { calculationMode, profile } = this.editor;
      const keyRoutes = functionKeyRoutes(calculationMode, profile);
      const groups = new Map();
      for (const item of functions.values()) {
        const key = "fn:" + item.id;
        if (item.hiddenInMenu || keyRoutes.has(key) || !this.editor.canUse(key)) continue;
        if (!groups.has(item.group)) groups.set(item.group, []);
        groups.get(item.group).push(item);
      }

      const memoryTools = new Map();
      if (this.editor.canUse("fn:var:M") && calculationMode !== "check") {
        memoryTools.set("Speicher", () => this.createMemoryTools());
      }
      if (supportsCalculationMode(calculationMode, "vector")) {
        memoryTools.set("Vektorspeicher", () => this.createStructuredMemoryTools(false));
      }
      if (supportsCalculationMode(calculationMode, "matrix")) {
        memoryTools.set("Matrixspeicher", () => this.createStructuredMemoryTools(true));
      }
      const categories = new Set([...groups.keys(), ...memoryTools.keys()]);
      if (!categories.size) {
        this.menuFeedback = null;
        return content;
      }

      const category = document.createElement("select");
      category.setAttribute("aria-label", "Funktionsgruppe");
      const sections = new Map([
        ["Rechnen", []], ["Werte und Speicher", []], ["Einheiten", []],
      ]);
      for (const name of categories) {
        const section = name.startsWith("Einheiten") ? "Einheiten" :
          name === functionGroup.constants || ["Speicher", "Vektorspeicher", "Matrixspeicher"].includes(name)
            ? "Werte und Speicher" : "Rechnen";
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name.replace(/^Einheiten · /, "");
        sections.get(section).push(option);
      }
      for (const [label, options] of sections) {
        if (!options.length) continue;
        const group = document.createElement("optgroup");
        group.label = label;
        group.append(...options);
        category.append(group);
      }
      const defaults = { complex: complexGroup, vector: "Vektorspeicher", matrix: matrixGroup, algebra: "Vektorspeicher" };
      category.value = this.editor.functionCategory ?? defaults[calculationMode] ?? functionGroup.common;
      if (!category.value) category.selectedIndex = 0;
      const list = document.createElement("div");
      list.className = "lia-calculator-science-list";
      list.tabIndex = 0;
      list.setAttribute("role", "group");
      list.setAttribute("aria-label", "Funktionen der gewählten Gruppe");
      this.menuFeedback = document.createElement("div");
      this.menuFeedback.className = "lia-calculator-menu-feedback";
      this.menuFeedback.setAttribute("role", "status");
      const showCategory = () => {
        const keepFocus = list.contains(document.activeElement);
        this.editor.functionCategory = category.value;
        const buttons = (groups.get(category.value) ?? []).map(item => this.functionButton(item));
        list.replaceChildren(...buttons);
        const tools = memoryTools.get(category.value);
        if (tools) list.prepend(tools());
        if (category.value === functionGroup.constants) {
          list.append(this.referenceLink("CODATA 2010 · NIST", constantSource),
            this.referenceLink("Temperaturbezug · NIST SP 811", unitSource));
        } else if (category.value.startsWith("Einheiten")) {
          list.append(this.referenceLink("Umrechnungsfaktoren · NIST SP 811", unitSource));
        }
        list.scrollTop = 0;
        this.menuFeedback.textContent = "";
        this.fitMenuMath();
        if (keepFocus) category.focus({ preventScroll: true });
      };
      category.addEventListener("change", showCategory);
      showCategory();
      content.append(category, list, this.menuFeedback);
      return content;
    }

    referenceLink(label, url) {
      const link = document.createElement("a");
      link.className = "lia-calculator-reference";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = label;
      return link;
    }

    functionButton(item) {
      const key = "fn:" + item.id;
      const button = this.toolButton("", () => {
        this.updateDisplay(key);
        this.reportMenuAction(item.label + " eingefügt");
      });
      button.classList.add("lia-calculator-function");
      button.dataset.key = key;
      button.setAttribute("aria-label", item.label);
      const symbol = document.createElement("span");
      symbol.className = "lia-calculator-menu-math";
      renderMath(symbol, item.tex(item.slots.map(() => "\\Box"), this.editor.mode === "linear"));
      const description = document.createElement("span");
      const name = document.createElement("span");
      name.textContent = item.description ?? item.label;
      description.append(name);
      const reference = item.reference;
      if (reference?.value) {
        const quantity = document.createElement("small");
        quantity.className = "lia-calculator-menu-math";
        renderMath(quantity, (reference.exact ? "" : "\\approx ") + numberTex(reference.value.replace("e+", "e")) + unitTex(reference.unit));
        const edition = document.createElement("small");
        edition.textContent = reference.unit ? reference.date : reference.date + " · dimensionslos";
        description.append(quantity, edition);
        button.title = reference.source;
      }
      button.append(symbol, description);
      return button;
    }

    createStructuredMemoryTools(matrix) {
      const slots = matrix ? matrixSlots : vectorSlots;
      const memory = matrix ? this.editor.matrixMemory : this.editor.vectorMemory;
      const root = document.createElement("div");
      root.className = "lia-calculator-memory";
      const slot = document.createElement("select");
      slot.setAttribute("aria-label", matrix ? "Matrixspeicherziel" : "Vektorspeicherziel");
      for (const name of slots) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = name;
        slot.append(option);
      }

      const memoryValue = document.createElement("output");
      memoryValue.className = "lia-calculator-menu-math";
      memoryValue.setAttribute("aria-label", matrix ? "Gespeicherte Matrix" : "Gespeicherter Vektor");
      const showValue = () => {
        const value = memory.get(slot.value);
        if (value) {
          const { tex, rounded } = formatValue(value, this.editor, this.editor.cursor);
          renderMath(memoryValue, "\\mathrm{" + slot.value + "}" + (rounded ? "\\approx " : "=") + tex);
        } else {
          memoryValue.textContent = slot.value + " ist leer";
        }
        this.fitMenuMath();
      };
      slot.addEventListener("change", showValue);

      const run = (action, message) => {
        try {
          action(slot.value);
        } catch (issue) {
          if (!(issue instanceof FormulaError)) throw issue;
          this.editor.issue = issue;
        }
        this.renderDisplay();
        showValue();
        this.reportMenuAction(message(slot.value));
      };
      const cells = matrix ? "Zellen" : "Komponenten";
      const save = this.toolButton(matrix ? "Matrix speichern" : "Vektor speichern", () =>
        run(name => matrix ? this.editor.storeMatrix(name) : this.editor.storeVector(name), name => "In " + name + " gespeichert"));
      const insert = this.toolButton(cells + " einfügen", () =>
        run(name => matrix ? this.editor.insertStoredMatrix(name) : this.editor.insertStoredVector(name),
          name => cells + " aus " + name + " eingefügt"));
      const actions = document.createElement("div");
      actions.className = "lia-calculator-memory-actions lia-calculator-structured-memory-actions";
      actions.append(save, insert);
      root.append(slot, actions, memoryValue);
      showValue();
      return root;
    }

    createMemoryTools() {
      const root = document.createElement("div");
      root.className = "lia-calculator-memory";
      const variable = document.createElement("select");
      variable.setAttribute("aria-label", "Speicherziel");
      for (const name of scientificVariables) {
        const option = document.createElement("option");
        option.value = name;
        option.textContent = "Variable " + name;
        variable.append(option);
      }
      const memoryValue = document.createElement("output");
      memoryValue.className = "lia-calculator-menu-math";
      memoryValue.setAttribute("aria-label", "Speicherwert");
      const showValue = (name = variable.value) => {
        const current = formatValue(this.editor.readVariable(name), this.editor, this.editor.cursor);
        renderMath(memoryValue, name + (current.rounded ? "\\approx " : "=") + current.tex);
        this.fitMenuMath();
      };
      const store = (name, operation) => {
        try {
          this.editor.storeVariable(name, operation);
        } catch (issue) {
          if (!(issue instanceof FormulaError)) throw issue;
          this.editor.issue = issue;
        }
        this.renderDisplay();
        showValue(name);
        this.reportMenuAction();
      };
      variable.addEventListener("change", () => showValue());

      const memoryActions = document.createElement("div");
      memoryActions.className = "lia-calculator-memory-actions";
      const plus = this.toolButton("", () => store("M", "+"));
      const minus = this.toolButton("", () => store("M", "-"));
      plus.setAttribute("aria-label", "Zum Speicher M addieren");
      minus.setAttribute("aria-label", "Vom Speicher M abziehen");
      renderMath(plus, "M^+");
      renderMath(minus, "M^-");
      memoryActions.append(this.toolButton("Ergebnis speichern", () => store(variable.value)), plus, minus);
      root.append(variable, memoryActions, memoryValue, this.createVariableInputs());
      showValue();
      return root;
    }

    createVariableInputs() {
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Variablenwerte eingeben";
      const form = document.createElement("form");
      form.className = "lia-calculator-variable-values";
      const inputs = new Map();
      for (const name of scientificVariables.filter(name => name !== "M")) {
        const label = document.createElement("label");
        const symbol = document.createElement("span");
        renderMath(symbol, name);
        const input = document.createElement("input");
        input.type = "text";
        input.inputMode = "decimal";
        input.maxLength = 100;
        input.setAttribute("aria-label", "Wert für " + name);
        const value = this.editor.readVariable(name);
        if (isExact(value)) {
          input.placeholder = value.numerator + (value.denominator === 1n ? "" : "/" + value.denominator);
        } else {
          try {
            input.placeholder = String(asNumber(value, this.editor.cursor, this.editor)).replace(".", ",");
          } catch (issue) {
            if (!(issue instanceof FormulaError)) throw issue;
          }
        }
        label.append(symbol, input);
        form.append(label);
        inputs.set(name, input);
      }
      const evaluateButton = document.createElement("button");
      evaluateButton.className = "lia-calculator-tool";
      evaluateButton.type = "submit";
      evaluateButton.textContent = "Mit Werten berechnen";
      form.append(evaluateButton);
      form.addEventListener("submit", event => {
        event.preventDefault();
        const values = [...inputs].map(([name, input]) => [name, input.value]);
        if (this.editor.assignVariables(values)) {
          this.updateDisplay("=");
          this.reportMenuAction("Ergebnis berechnet");
        } else {
          this.renderDisplay();
          this.reportMenuAction();
        }
      });
      details.append(summary, form);
      return details;
    }

    renderHistory() {
      if (!this.historyList) return;
      const { history, result } = this.editor;
      const first = result ? 1 : 0;
      if (this.historyHead === history[0] && this.historyStart === first) return;
      this.historyHead = history[0];
      this.historyStart = first;

      const entries = history.slice(first).reverse().map(({ term, result }, offset) => {
        const index = history.length - 1 - offset;
        const button = this.toolButton("", () => {
          this.editor.recall(index);
          this.renderDisplay();
          this.resumeEditing();
        });
        button.classList.add("lia-calculator-history-entry");
        button.setAttribute("aria-label", "Rechnung " + (index + 1) + " übernehmen");
        const expression = document.createElement("span");
        const answer = document.createElement("span");
        renderMath(expression, term);
        renderMath(answer, result);
        button.append(expression, answer);
        return button;
      });
      this.historyList.replaceChildren(...entries);
    }

    fitTape(showInput = false) {
      if (!this.tape) return;
      const height = this.display.getBoundingClientRect().height;
      if (height === 0) return;
      if (showInput) this.followInput = true;
      const limit = Math.ceil(height) + "px";
      if (this.tape.style.getPropertyValue("--lia-calculator-input-height") !== limit) {
        this.tape.style.setProperty("--lia-calculator-input-height", limit);
      }
      if (this.followInput) this.tape.scrollTop = this.tape.scrollHeight;
    }

    handleKey = (event) => {
      const menuOpen = this.scienceDrawer && !this.scienceDrawer.hidden;
      if (event.key === "Escape" && (menuOpen || this.shiftLatched)) {
        event.preventDefault();
        event.stopPropagation();
        if (menuOpen) {
          this.resumeEditing();
        } else {
          this.shiftLatched = false;
          this.renderShift();
        }
        return;
      }
      if (menuOpen) {
        if (this.scienceDrawer.contains(event.target) &&
            (arrowKeys.has(event.key) || ["PageUp", "PageDown", "Home", "End", " "].includes(event.key))) {
          event.stopPropagation();
        }
        return;
      }
      const sheet = this.editor.spreadsheet;
      const sheetTarget = sheet && (this.display.contains(event.target) || this.spreadsheetControls.scroll.contains(event.target));
      if (sheetTarget && !event.altKey && (event.ctrlKey || event.metaKey)) {
        const action = { c: "copy", x: "cut", v: "paste" }[event.key.toLowerCase()];
        if (action && !sheet.editing) {
          event.preventDefault();
          event.stopPropagation();
          this.spreadsheetClipboard(action);
        }
        return;
      }
      if (sheetTarget && event.key === "F2") {
        event.preventDefault();
        event.stopPropagation();
        this.editor.beginSpreadsheetEdit(true);
        this.renderDisplay();
        this.calculatorFocusTarget().focus({ preventScroll: true });
        return;
      }
      if (event.altKey || event.ctrlKey || event.metaKey || event.target.closest("select, input")) return;
      if (event.key === "Shift") {
        this.setShiftHeld(true);
        return;
      }
      if (event.key === "Enter" && event.target.closest("button") && !sheetTarget) return;
      if (this.editor.result?.valueTable && this.valueTableControls.scroll.contains(event.target) &&
          (arrowKeys.has(event.key) || ["PageUp", "PageDown", "Home", "End", " "].includes(event.key))) {
        event.stopPropagation();
        return;
      }
      if (this.historyList?.childElementCount && (event.key === "PageUp" || event.key === "PageDown")) {
        event.preventDefault();
        event.stopPropagation();
        this.tape.scrollTop += this.tape.clientHeight * (event.key === "PageUp" ? -1 : 1);
        return;
      }

      const fromBaseKeyboard = this.editor.calculationMode === "base"
        ? baseKeyboardKeys.get(event.key) ?? (/^[a-f]$/i.test(event.key) ? event.key.toUpperCase() : undefined)
        : undefined;
      const fromVectorKeyboard = supportsCalculationMode(this.editor.calculationMode, "vector") ? vectorKeyboardKeys.get(event.key) : undefined;
      const fromMatrixKeyboard = supportsCalculationMode(this.editor.calculationMode, "matrix") ? matrixKeyboardKeys.get(event.key) : undefined;
      const fieldKey = event.key === ";" && this.editor.canUse("nextField") ? "nextField" : undefined;
      const fromCheckKeyboard = this.editor.calculationMode === "check" && Object.hasOwn(comparisonOperators, event.key);
      const fromSheetKeyboard = sheet && sheetReferenceKey.test(event.key.toUpperCase()) ? event.key.toUpperCase() : undefined;
      const key = fromCheckKeyboard ? "compare:" + event.key :
        fromSheetKeyboard ?? fieldKey ?? fromMatrixKeyboard ?? fromVectorKeyboard ?? fromBaseKeyboard ?? keyboardKeys.get(event.key) ?? event.key;
      const isFunction = key.startsWith("fn:") && functions.has(key.slice(3));
      const isComparison = fromCheckKeyboard ||
        this.editor.calculationMode === "inequality" && Object.hasOwn(inequalityComparisons, key);
      if (!keyValues.has(key) && !fromSheetKeyboard && !arrowKeys.has(key) && !isFunction && !isComparison) return;

      event.preventDefault();
      event.stopPropagation();
      this.updateDisplay(key);
      this.calculatorFocusTarget().focus({ preventScroll: true });
    };

    updateDisplay(key) {
      this.clearTransfer();
      this.editor.press(key);
      this.renderDisplay();
    }

    renderDisplay() {
      const { tex, points } = this.editor.render(true);
      const cleanTex = this.editor.render().tex;
      renderMath(this.displayValue, tex, cleanTex);
      this.caret = null;
      this.anchors = [];
      this.placeholders = new Map();

      // The generated colors bind zero-width caret positions and empty fields
      // to the editor without enabling trusted HTML in KaTeX.
      const visual = this.displayValue.querySelector(".katex-html");
      for (const anchor of visual?.querySelectorAll('[style*="color"]') ?? []) {
        const rgb = anchor.style.color.match(/\d+/g);
        if (!rgb) continue;
        const id = Number(rgb[0]) * 65536 + Number(rgb[1]) * 256 + Number(rgb[2]);
        const point = points[id - 1];
        if (!point) continue;

        anchor.style.removeProperty("color");
        if (!anchor.classList.contains("mspace")) {
          anchor.classList.add("lia-calculator-placeholder");
          this.placeholders.set(anchor, point);
          continue;
        }
        this.anchors.push({ anchor, point });
        if (point.row === this.editor.cursor.row && point.offset === this.editor.cursor.offset) {
          this.caret = anchor;
          anchor.classList.add("lia-calculator-caret");
          if ((gridModes.has(this.editor.calculationMode) || this.editor.calculationMode === "statistics") && this.editor.issue) {
            anchor.classList.add("lia-calculator-invalid-caret");
          }
        }
      }
      const mathml = this.displayValue.querySelector(".katex-mathml");
      for (const positionMarker of mathml?.querySelectorAll("mstyle[mathcolor]") ?? []) {
        if (positionMarker.textContent.trim()) positionMarker.removeAttribute("mathcolor");
        else positionMarker.remove();
      }
      const annotation = mathml?.querySelector("annotation");
      if (annotation) annotation.textContent = cleanTex;

      const result = this.editor.result?.valueTable ? "" : this.editor.resultTex();
      this.resultValue.hidden = !result;
      if (result) renderMath(this.resultValue, result);
      else this.resultValue.replaceChildren();
      this.renderMessage();
      this.display.setAttribute("aria-invalid", String(Boolean(this.editor.issue)));
      this.renderSettings();
      this.renderHistory();
      this.fitTape(true);
      this.revealCaret();
    }

    selectCursor = (event) => {
      let nearest;
      let distance = Infinity;
      // In stacked TeX fields a neighbouring row can receive the pointer even over the visible box.
      for (const [placeholder, point] of this.placeholders) {
        const box = placeholder.getBoundingClientRect();
        if (event.clientX < box.left - 1 || event.clientX > box.right + 1 ||
            event.clientY < box.top - 1 || event.clientY > box.bottom + 1) continue;
        const horizontal = event.clientX - (box.left + box.width / 2);
        const vertical = event.clientY - (box.top + box.height / 2);
        const score = horizontal ** 2 + vertical ** 2;
        if (score < distance) {
          distance = score;
          nearest = point;
        }
      }
      nearest ??= this.placeholders.get(event.target.closest(".lia-calculator-placeholder"));
      if (!nearest) {
        for (const { anchor, point } of this.anchors) {
          const box = anchor.getBoundingClientRect();
          const size = parseFloat(getComputedStyle(anchor).fontSize);
          const horizontal = event.clientX - box.left;
          const vertical = event.clientY - (box.top - size * 0.3);
          const score = horizontal ** 2 + 4 * vertical ** 2;
          if (score < distance) {
            distance = score;
            nearest = point;
          }
        }
      }
      if (!nearest) return;

      if (this.editor.spreadsheet) this.editor.beginSpreadsheetEdit(true);
      this.editor.setCursor(nearest);
      this.renderDisplay();
      this.display.focus({ preventScroll: true });
    };

    revealCaret = () => {
      const distribution = this.editor.calculationMode === "distribution";
      if (!this.caret || this.editor.result) {
        this.display.scrollLeft = this.display.scrollWidth;
        if (distribution && this.editor.result) {
          this.display.scrollTop += this.resultValue.getBoundingClientRect().top - this.display.getBoundingClientRect().top - 4;
        }
        return;
      }

      const box = this.display.getBoundingClientRect();
      const caretBox = this.caret.getBoundingClientRect();
      const caret = caretBox.left;
      if (distribution) {
        const font = parseFloat(getComputedStyle(this.caret).fontSize);
        const top = box.top + font;
        const bottom = box.bottom - font / 2;
        if (caretBox.top < top) this.display.scrollTop += caretBox.top - top;
        if (caretBox.top > bottom) this.display.scrollTop += caretBox.top - bottom;
      }
      const start = box.left + this.display.clientLeft + 5;
      const end = box.left + this.display.clientLeft + this.display.clientWidth - 5;
      if (caret < start) this.display.scrollLeft += caret - start;
      if (caret > end) this.display.scrollLeft += caret - end;
    };

    layout = () => {
      const viewport = window.visualViewport;
      const left = viewport?.offsetLeft ?? 0;
      const top = viewport?.offsetTop ?? 0;
      const width = viewport?.width ?? document.documentElement.clientWidth;
      const height = viewport?.height ?? document.documentElement.clientHeight;
      const panel = this.panel;
      panel.style.setProperty("--lia-calculator-max-width", `${Math.max(0, width - 2 * edgeGap)}px`);
      panel.style.setProperty("--lia-calculator-max-height", `${Math.max(0, height - 2 * edgeGap)}px`);

      const size = panel.getBoundingClientRect();
      if (pendingTransfer?.calculator === this) {
        panel.style.left = `${left + width - size.width - edgeGap}px`;
        panel.style.top = `${top + height - size.height - edgeGap}px`;
        return;
      }
      if (!this.position) {
        const anchor = this.launcher.getBoundingClientRect();
        const below = anchor.bottom + edgeGap;
        const above = anchor.top - size.height - edgeGap;
        const beside = anchor.right + edgeGap;
        this.position = {
          left: beside + size.width <= left + width - edgeGap ? beside : anchor.left,
          top: below + size.height <= top + height - edgeGap || above < top + edgeGap
            ? below
            : above,
        };
      }

      this.position.left = Math.max(left + edgeGap,
        Math.min(this.position.left, left + width - size.width - edgeGap));
      this.position.top = Math.max(top + edgeGap,
        Math.min(this.position.top, top + height - size.height - edgeGap));
      panel.style.left = `${this.position.left}px`;
      panel.style.top = `${this.position.top}px`;
    };

    startDrag = (event) => {
      if (event.button !== 0 || this.drag || pendingTransfer?.calculator === this || event.target.closest("button")) return;

      event.preventDefault();
      const handle = event.currentTarget;
      handle.setPointerCapture(event.pointerId);
      this.drag = {
        handle,
        id: event.pointerId,
        offsetX: event.clientX - this.position.left,
        offsetY: event.clientY - this.position.top,
      };
    };

    moveDrag = (event) => {
      if (event.pointerId !== this.drag?.id) return;

      this.position.left = event.clientX - this.drag.offsetX;
      this.position.top = event.clientY - this.drag.offsetY;
      this.layout();
    };

    endDrag = (event) => {
      const drag = this.drag;
      if (!drag || (event && event.pointerId !== drag.id)) return;

      this.drag = null;
      if (drag.handle.hasPointerCapture(drag.id)) {
        drag.handle.releasePointerCapture(drag.id);
      }
    };
  }

  const sharedView = document.querySelector("[data-lia-calculator-result]");
  if (sharedView) {
    openSharedResult(sharedView);
    return;
  }

  function chooseTransferField(event) {
    const calculator = pendingTransfer?.calculator;
    if (!calculator) return;
    if (event.type === "keydown" && event.key === "Escape") {
      calculator.cancelTransferSelection();
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const field = event.target.closest?.("input, textarea");
    if (!field || (event.type === "keydown" && event.key !== "Enter")) return;
    if (calculator.fillCourseField(field) && event.type === "keydown") {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  document.addEventListener("click", chooseTransferField, true);
  document.addEventListener("keydown", chooseTransferField, true);
  document.addEventListener("click", (event) => {
    const launcher = event.target.closest?.(".lia-calculator-launcher");
    if (!launcher) return;

    let calculator = windows.get(launcher);
    if (!calculator) {
      if (!windows.size) observer.observe(document.body, { childList: true, subtree: true });
      calculator = new CalculatorWindow(launcher);
      windows.set(launcher, calculator);
    }
    calculator.toggle();
  });
  document[installed] = true;
})();
