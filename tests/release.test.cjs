const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const project = path.resolve(__dirname, "..");
const code = fs.readFileSync(path.join(project, "calculator.js"), "utf8");
const document = {};
const scope = vm.createContext({ document, structuredClone, TextEncoder, TextDecoder, btoa, atob });
vm.runInContext(fs.readFileSync(path.join(project, "vendor/katex-0.17.0/lia-katex.js"), "utf8"), scope);
const katex = document[Symbol.for("lia-calculator.katex")];
const {
  FormulaEditor, fraction, signedWord, complexValue, newRow, position, evaluateRow,
  evaluatorFor, functions, calculationModes, modeExamples, helpExampleFor, helpRoute, functionKeyRoutes, resultInputText,
  asNumber, canUseKey, packSharedNumber, unpackSharedNumber, decodeSharedState, encodeSharedState,
} = vm.runInContext(code.slice(code.indexOf("  const precedence"), code.indexOf("  class CalculatorWindow {")) +
  "\n({ FormulaEditor, fraction, signedWord, complexValue, newRow, position, evaluateRow, evaluatorFor, " +
  "functions, calculationModes, modeExamples, helpExampleFor, helpRoute, functionKeyRoutes, resultInputText, asNumber, canUseKey, " +
  "packSharedNumber, unpackSharedNumber, decodeSharedState, encodeSharedState })", scope);

function expression(input, owner) {
  const row = newRow(owner);
  row.items = typeof input === "string" ? [...input] : [{ kind: "value", value: input }];
  return row;
}

function call(id, args = [], configure) {
  const command = functions.get(id);
  const editor = new FormulaEditor("wissenschaftlich", command.calculationMode ?? "real");
  const context = evaluatorFor(editor);
  if (configure) configure(context);
  const root = newRow(null);
  const node = { kind: "call", command: id, parent: root, fields: [] };
  node.fields = args.map(arg => expression(arg, node));
  root.items.push(node);
  return evaluateRow(root, context);
}

function exact(value, n, d = 1n) {
  assert.equal(value.numerator, n);
  assert.equal(value.denominator, d);
}

function close(value, expected, absolute = 2e-14, relative = 5e-12) {
  assert.ok(Math.abs(value - expected) <= Math.max(absolute, Math.abs(expected) * relative),
    value + " außerhalb der Toleranz für " + expected);
}

function numeric(value) {
  return asNumber(value, undefined);
}

function angleDegrees(value) {
  return numeric(value.angle) * (value.unit === "rad" ? 180 / Math.PI : value.unit === "gon" ? 0.9 : 1);
}

const scalarCases = [
  ["exp", ["0"], 1n], ["tenPower", ["-2"], 1n, 100n], ["ln", ["1"], 0n],
  ["log10", ["100"], 2n], ["logBase", ["2", "16"], 4n],
  ["sin", ["30"], 1n, 2n], ["cos", ["60"], 1n, 2n], ["tan", ["45"], 1n],
  ["sinh", ["0"], 0n], ["cosh", ["0"], 1n], ["tanh", ["0"], 0n],
  ["asinh", ["0"], 0n], ["acosh", ["1"], 0n], ["atanh", ["0"], 0n],
  ["abs", ["-3"], 3n], ["percent", ["25"], 1n, 4n], ["factorial", ["5"], 120n],
  ["permutation", ["5", "2"], 20n], ["combination", ["5", "2"], 10n],
  ["gcd", ["28", "35"], 7n], ["lcm", ["9", "15"], 45n], ["trunc", ["-3.5"], -3n],
  ["floor", ["-3.5"], -4n], ["round", ["1.23456", "4"], 6173n, 5000n],
  ["randomInt", ["4", "4"], 4n], ["ans", [], 0n],
  ["mixedFraction", ["2", "1", "3"], 7n, 3n], ["periodic", ["0", "03"], 1n, 33n],
  ["periodicMixed", ["0", "1", "6"], 1n, 6n],
];

for (const [command, argumentsForCase, numerator, denominator] of scalarCases) {
  test(command, () => exact(call(command, argumentsForCase), numerator, denominator));
}

test("Winkel, Konstanten und Koordinaten", () => {
  const q = fraction;
  assert.equal(call("euler").euler, true);
  exact(call("pi").pi, 1n);
  for (const [tag, value] of [["deg", "30"], ["rad", "1"], ["gon", "100"]]) {
    const angle = call(tag, [value]);
    assert.equal(angle.unit, tag);
    assert.equal(numeric(angle.angle), Number(value));
  }
  exact(call("dms", ["12", "30", "0"]).angle, 25n, 2n);
  for (const [id, input, expected] of [["asin", q(1n, 2n), 30], ["acos", q(0n), 90], ["atan", q(1n), 45]]) {
    close(angleDegrees(call(id, [input])), expected);
  }
  const polar = call("polar", ["3", "4"]);
  exact(polar.items[0][1], 5n);
  close(angleDegrees(polar.items[1][1]), 53.13010235415598);
  const cartesian = call("cartesian", ["2", "90"]);
  exact(cartesian.items[0][1], 0n);
  exact(cartesian.items[1][1], 2n);
  const division = call("remainder", ["17", "5"]);
  exact(division.items[0][1], 3n);
  exact(division.items[1][1], 2n);
  assert.equal(call("primeFactors", ["60"]).factors, "2^{2}\\cdot 3\\cdot 5");
  const random = call("random");
  assert.ok(numeric(random) >= 0 && numeric(random) < 1);
  assert.equal(1000n % random.denominator, 0n);
  for (const name of ["A","B","C","D","E","F","x","y","M"]) {
    exact(call("var:" + name, [], context => context.values.set(name, q(7n))), 7n);
  }
});

test("Reelle, komplexe und strukturierte Werte", () => {
  const q = fraction;
  const complex = complexValue(q(3n), q(4n));
  exact(call("i").complex.imaginary, 1n);
  exact(call("realPart", [complex]), 3n);
  exact(call("imaginaryPart", [complex]), 4n);
  exact(call("complexAbs", [complex]), 5n);
  exact(call("conjugate", [complex]).complex.imaginary, -4n);
  close(angleDegrees(call("complexArg", [complexValue(q(1n), q(1n))])), 45);
  const polar = call("polarComplex", ["2", "45"]);
  exact(polar.complex.real.radicals[1], 1n);
  exact(polar.complex.imaginary.radicals[1], 1n);
  assert.equal(call("baseNot", [signedWord(0n)]).word, -1n);
  assert.equal(call("baseNeg", [signedWord(7n)]).word, -7n);
  const basis = new FormulaEditor("wissenschaftlich", "base");
  for (const [operator, expected] of [["AND", 8n], ["OR", 14n], ["XOR", 6n], ["XNOR", -7n]]) {
    basis.clear();
    basis.radix = 2;
    for (const key of ["1","0","1","0",operator,"1","1","0","0","="]) basis.press(key);
    assert.equal(basis.result.word, expected);
  }
  basis.clear();
  basis.radix = 10;
  for (const key of ["-","7","/","2","="]) basis.press(key);
  assert.equal(basis.result.word, -3n);
  basis.clear();
  for (const key of [..."2147483647","+","1","="]) basis.press(key);
  assert.match(basis.issue.message, /Überlauf|32-Bit/);
  basis.clear();
  basis.radix = 2;
  basis.press("2");
  assert.match(basis.issue.message, /Basis/);
  const a = call("vector2", ["3", "4"]);
  exact(call("vectorAbs", [a]), 5n);
  exact(call("vectorUnit", [a]).vector[0], 3n, 5n);
  exact(call("vectorUnit", [a]).vector[1], 4n, 5n);
  assert.equal(call("vector3", ["1", "2", "3"]).vector.length, 3);
  const angle = call("vectorAngle", [call("vector2", ["1", "0"]), call("vector2", ["0", "1"])]);
  close(angleDegrees(angle), 90);
  const matrix = { matrix: [[q(2n), q(1n)], [q(1n), q(1n)]] };
  exact(call("matrixDet", [matrix]), 1n);
  exact(call("matrixInv", [matrix]).matrix[0][1], -1n);
  exact(call("matrixInv", [matrix]).matrix[1][1], 2n);
  exact(call("matrixAbs", [{ matrix: [[q(-2n)]] }]).matrix[0][0], 2n);
  exact(call("matrixTranspose", [{ matrix: [[q(1n), q(2n)]] }]).matrix[1][0], 2n);
  const singular = { matrix: [[q(1n), q(2n)], [q(2n), q(4n)]] };
  for (const id of ["matrixRef", "matrixRref"]) exact(call(id, [singular]).matrix[1][1], 0n);
  exact(call("matrixIdentity", ["2"]).matrix[1][1], 1n);
  for (let rows = 1; rows <= 4; rows++) {
    for (let columns = 1; columns <= 4; columns++) {
      const result = call("matrix" + rows + "x" + columns, Array.from({ length: rows * columns }, (_, i) => String(i + 1)));
      assert.equal(result.matrix.length, rows);
      assert.equal(result.matrix[0].length, columns);
      exact(result.matrix[rows - 1][columns - 1], BigInt(rows * columns));
    }
  }
  for (const name of ["VctA", "VctB", "VctC", "VctD", "VctAns"]) {
    const result = call("vct:" + name, [], context => {
      context.vectorMemory.set(name, a);
      context.vectorAns = a;
    });
    exact(result.vector[0], 3n);
  }
  for (const name of ["MatA", "MatB", "MatC", "MatD", "MatAns"]) {
    const result = call("mat:" + name, [], context => {
      context.matrixMemory.set(name, matrix);
      context.matrixAns = matrix;
    });
    exact(result.matrix[0][0], 2n);
  }
});

test("Abhängige Terme und numerische Analysis", () => {
  const nodeWithX = (id, args, index, term, expected) => {
    const editor = new FormulaEditor();
    const node = { kind: "call", command: id, parent: editor.root, fields: [] };
    node.fields = args.map(value => expression(value, node));
    node.fields[index].items = term.map(token => token === "x" ?
      { kind: "call", command: "var:x", fields: [], parent: node.fields[index] } : token);
    editor.root.items.push(node);
    const result = evaluateRow(editor.root, evaluatorFor(editor));
    if (expected !== undefined) close(numeric(result), expected, 1e-8, 1e-7);
    return result;
  };
  exact(nodeWithX("sum", ["1","3","0"], 2, ["x"]), 6n);
  exact(nodeWithX("product", ["1","3","0"], 2, ["x"]), 6n);
  nodeWithX("integral", ["0","1","0"], 2, ["x","*","x"], 1/3);
  nodeWithX("derivative", ["2","0"], 1, ["x","*","x"], 4);
  const solution = nodeWithX("solve", ["0","2","1"], 0, ["x","*","x"]);
  close(numeric(solution.primary), Math.SQRT2, 1e-9, 1e-9);
  assert.ok(Math.abs(numeric(solution.items[1][1])) < 1e-9);
});

test("Grenzen und Fehler am Funktionsargument", () => {
  for (const [id, input, error] of [
    ["ln", ["0"], /positiv/], ["logBase", ["1","2"], /basis/i],
    ["asin", ["2"], /1/], ["acosh", ["0"], /mindestens 1/], ["atanh", ["1"], /zwischen/],
    ["factorial", ["1001"], /1000/], ["permutation", ["2","3"], /r/],
    ["gcd", ["0.5","3"], /Ganzzahl|ganze Zahl/], ["remainder", ["5","0"], /Division durch 0/],
    ["primeFactors", ["0"], /1/], ["round", ["1","16"], /15/],
    ["randomInt", ["2","1"], /Obergrenze/], ["mixedFraction", ["2","3","3"], /Zähler/],
    ["periodic", ["0",""], /Ziffern/], ["matrixIdentity", ["5"], /4/],
  ]) assert.throws(() => call(id, input), error, id);
  const basic = new FormulaEditor("grundlagen", "matrix");
  for (const id of ["periodic", "matrixDet", "sin", "sheet-sum"]) {
    assert.equal(basic.canUse("fn:" + id), false);
    basic.root.items = [{ kind: "call", command: id, fields: [] }];
    assert.throws(() => evaluateRow(basic.root, evaluatorFor(basic)), /nicht freigegeben/);
  }
});

test("Rechenwert, Rundung und Folgerechnung", () => {
  const editor = new FormulaEditor();
  for (const key of ["root", "8", "="]) editor.press(key);
  assert.equal(editor.resultTex(), "2\\sqrt{2}");
  editor.clear();
  for (const key of ["1", "/", "3", "="]) editor.press(key);
  exact(editor.result, 1n, 3n);
  editor.resultMode = "periodic";
  assert.equal(editor.resultTex(), "0{,}\\overline{3}");
  exact(editor.result, 1n, 3n);
  editor.result = fraction(-7n, 3n);
  editor.resultMode = "mixed";
  assert.equal(editor.resultTex(), "-2\\,\\frac{1}{3}");
  editor.result = fraction(1n, 97n);
  editor.resultMode = "periodic";
  assert.ok(editor.resultTex().startsWith("\\approx "));
  editor.result = fraction(1n, 3n);
  editor.resultMode = "fraction";
  editor.notation = "fix";
  editor.digits = 2;
  assert.equal(editor.resultTex(), "\\approx 0{,}33");
  exact(editor.result, 1n, 3n);
  for (const key of ["*", "3", "="]) editor.press(key);
  exact(editor.result, 1n);
  exact(call("roundDisplay", [fraction(1n, 3n)], context => {
    context.notation = "fix";
    context.digits = 2;
  }), 33n, 100n);
});

function numberFromReference(text) {
  if (typeof text === "number") return text;
  const [top, bottom = "1"] = text.split("/");
  return Number(top) / Number(bottom);
}

test("Konstanten und alle Umrechnungsrichtungen gegen das Referenzregister", () => {
  let constants = 0, conversions = 0;
  for (const command of functions.values()) {
    const reference = command.reference;
    if (!reference) continue;
    if (reference.value !== undefined) {
      constants++;
      const result = call(command.id);
      assert.equal(result.unit, reference.unit);
      if (reference.exact) assert.equal(typeof result.primary.numerator, "bigint");
      close(numeric(result), Number(reference.value), 0);
    } else {
      conversions++;
      const factor = numberFromReference(reference.factor);
      const offset = numberFromReference(reference.offset);
      const expected = reference.reverse ? (1 - offset) / factor : factor + offset;
      close(numeric(call(command.id, ["1"])), expected, 0);
    }
  }
  assert.equal(constants, 47);
  assert.equal(conversions, 164);
  exact(call("constant:c0").primary, 299792458n);
  exact(call("convert:{}^\\circ F:{}^\\circ C:1", ["20"]).primary, 68n);
  exact(call("convert:{}^\\circ F:{}^\\circ C:0", ["68"]).primary, 20n);
});

test("Antwortübernahme verwendet das letzte erfolgreiche Ergebnis und Klartext", () => {
  const editor = new FormulaEditor();
  assert.equal(editor.lastResult, undefined);
  for (const key of ["1", "/", "3", "=", "clear", "1", "/", "0", "="]) editor.press(key);
  assert.equal(resultInputText(editor.lastResult, editor), "1/3");
  editor.resultMode = "decimal";
  assert.match(resultInputText(editor.lastResult, editor), /^0,333/);
  editor.resultMode = "fraction";
  for (const key of ["clear", "[", "3", "nextField", "4", "]", "="]) editor.press(key);
  assert.equal(resultInputText(editor.lastResult, editor), "3;4");
  assert.equal(functionKeyRoutes("real", "grundlagen").has("transfer"), true);
});

test("Menü und Hilfe berücksichtigen Haupttasten und erreichbare Zweitbelegungen je Modus", () => {
  const routes = mode => functionKeyRoutes(mode, "wissenschaftlich");
  const real = routes("real");
  const shifted = [
    ["fn:integral", "fn:derivative"], ["fn:product", "fn:sum"], ["fn:euler", "fn:pi"],
    ["fn:reciprocal", "fraction"], ["fn:factorial", "period"], ["indexedRoot", "root"],
    ["[", "("], ["]", ")"], ["nextField", "."],
    ["fn:logBase", "power"], ["fn:tenPower", "fn:log10"],
  ];
  for (const [command, key] of shifted) {
    assert.equal(real.get(command).key, key, command);
    assert.equal(real.get(command).shifted, true, command);
  }
  const basic = functionKeyRoutes("real", "grundlagen");
  assert.equal(basic.get("[").key, "[");
  assert.equal(basic.has("nextField"), false);
  assert.equal(routes("algebra").get("nextField").shifted, undefined);
  assert.equal(routes("complex").get("indexedRoot").shifted, undefined);
  assert.equal(routes("complex").get("fn:tenPower").shifted, undefined);
  assert.equal(routes("equation").get("fn:logBase").shifted, undefined);
  assert.equal(real.get("fn:periodicMixed").key, "period");
  assert.equal(real.get("fn:asin").key, "fn:sin");
  assert.equal(real.get("fn:asin").shifted, true);
  assert.equal(real.has("fn:solve"), false);
  assert.match(helpRoute(functions.get("periodicMixed"), real.get("fn:periodicMixed")), /Überstrich/);
  assert.equal(routes("base").has("fn:baseNot"), true);
  assert.equal(routes("check").has("fn:var:x"), true);
  assert.equal(routes("check").has("fn:ans"), false);
  assert.equal(routes("algebra").get("fn:matrixRef").shifted, true);
  assert.equal(routes("matrix").has("fn:matrixRef"), false);
  assert.equal(routes("spreadsheet").has("fn:sheet-sum"), true);
});

test("Hilferouten und KaTeX-Beispiele für alle registrierten Funktionen", () => {
  for (const mode of Object.keys(calculationModes)) {
    assert.ok(modeExamples[mode].length, mode);
    for (const [, , example] of modeExamples[mode]) katex.renderToString(example, { trust: false });
  }
  for (const command of functions.values()) {
    const mode = command.calculationMode ?? "real";
    const route = functionKeyRoutes(mode, "wissenschaftlich").get("fn:" + command.id);
    assert.ok(helpRoute(command, route), command.id);
    assert.equal(canUseKey("fn:" + command.id, "grundlagen", mode), false, command.id);
    const [example, limits] = helpExampleFor(command);
    assert.ok(example && limits, command.id);
    katex.renderToString(example, { trust: false });
    katex.renderToString(command.tex(command.slots.map(() => "\\Box"), false), { trust: false });
  }
});


test("Direkttasten übernehmen Operanden und das Semikolon wechselt Formelfelder", () => {
  const editor = new FormulaEditor();
  const press = (...keys) => keys.forEach(key => editor.press(key));
  press("4", "fn:reciprocal", "=");
  exact(editor.result, 1n, 4n);
  press("fn:reciprocal", "=");
  exact(editor.result, 4n);
  press("clear", "5", "fn:factorial", "=");
  exact(editor.result, 120n);
  press("clear", "0", "fn:reciprocal", "=");
  assert.match(editor.issue.message, /Division durch 0/);

  press("clear", "fn:sum", "1", "nextField", "3", "nextField", "fn:var:x", "nextField", "*", "2", "=");
  exact(editor.result, 12n);
  press("clear", "fn:product", "1", "nextField", "4", "nextField", "fn:var:x", "=");
  exact(editor.result, 24n);
  press("clear", "fn:integral", "0", "nextField", "1", "nextField", "fn:var:x", "power", "2", "=");
  close(numeric(editor.result), 1 / 3, 1e-8, 1e-7);
  press("clear", "fn:derivative", "2", "nextField", "fn:var:x", "power", "2", "=");
  close(numeric(editor.result), 4, 1e-8, 1e-7);
  for (const key of ["fn:integral", "fn:derivative", "fn:sum", "fn:product", "fn:reciprocal", "fn:factorial", "nextField"]) {
    assert.equal(canUseKey(key, "grundlagen", "real"), false);
  }
});


test("Eckige Klammern gruppieren und das Vektor-/Matrix-Tastenfeld rechnet", () => {
  const scalar = new FormulaEditor("grundlagen");
  for (const key of ["[", "2", "+", "3", "]", "*", "4", "="]) scalar.press(key);
  exact(scalar.result, 20n);
  assert.match(scalar.render().tex, /\\left\[2\+3\\right\]/);
  scalar.clear();
  for (const key of ["[", "1", ")"]) scalar.press(key);
  assert.match(scalar.issue.message, /\]/);
  scalar.press("]");
  scalar.press("=");
  exact(scalar.result, 1n);

  const editor = new FormulaEditor("wissenschaftlich", "algebra");
  const press = (...keys) => keys.flat().forEach(key => editor.press(key));
  const vector = (components) => ["fn:vector" + components.length,
    ...components.flatMap((component, index) => [...String(component),
      ...(index === components.length - 1 ? [] : ["nextField"])]), "nextField"];
  press(vector([1, 2]), "dot", vector([3, 4]), "=");
  exact(editor.result, 11n);
  assert.match(editor.render().tex, /\\circ/);
  press("clear", "2", "dot", "3", "=");
  assert.match(editor.issue.message, /Vektor/);
  press("clear", vector([1, 2, 3]), "cross", vector([4, 5, 6]), "=");
  assert.deepEqual(Array.from(editor.result.vector, value => value.numerator), [-3n, 6n, -3n]);
  press("clear", "fn:vectorAbs", vector([3, 4]), "=");
  exact(editor.result, 5n);
  press("clear", "fn:matrixDet", "matrix", "2", "nextField", "1", "nextField",
    "1", "nextField", "1", "=");
  exact(editor.result, 1n);
  assert.equal(editor.vectorAns.vector[1].numerator, 6n);
  assert.equal(canUseKey("fn:vector2", "wissenschaftlich", "real"), false);
  assert.equal(canUseKey("fn:matrixDet", "grundlagen", "algebra"), false);
});


test("Periodentaste übernimmt den Dezimalwert und bleibt exakt", () => {
  const editor = new FormulaEditor();
  const press = (...keys) => keys.forEach(key => editor.press(key));
  press("period", "0", "3", "=");
  exact(editor.result, 1n, 33n);
  assert.equal(editor.render().tex, "0{,}\\overline{03}");
  press("clear", "0", ".", "1", "period", "6", "=");
  exact(editor.result, 1n, 6n);
  assert.equal(editor.render().tex, "0{,}1\\overline{6}");
  press("clear", "0", ".", "1", "6", "ArrowLeft", "period", "=");
  exact(editor.result, 1n, 6n);
  press("clear", "-", "2", "period", "3", "=");
  exact(editor.result, -7n, 3n);
  press("clear", "1", ".", "period", "=");
  assert.match(editor.issue.message, /Ziffern/);
});


test("Berechnungen liest Vektorliterale mit Semikolon", () => {
  const editor = new FormulaEditor();
  const press = (...keys) => keys.forEach(key => editor.press(key));
  const components = () => Array.from(editor.result.vector, value => [value.numerator, value.denominator]);
  press("[", "3", "nextField", "4", "]", "=");
  assert.deepEqual(components(), [[3n, 1n], [4n, 1n]]);
  assert.equal(editor.render().tex, "\\begin{pmatrix}3\\\\4\\end{pmatrix}");
  press("clear", "[", "3", "nextField", "-", "2", "nextField", "1", "]", "=");
  assert.deepEqual(components(), [[3n, 1n], [-2n, 1n], [1n, 1n]]);
  press("clear", "2", "*", "[", "1", "/", "2", "nextField", "4", "]", "=");
  assert.deepEqual(components(), [[1n, 1n], [8n, 1n]]);
  press("clear", "[", "1", "nextField", "2", "]", "dot", "[", "3", "nextField", "4", "]", "=");
  exact(editor.result, 11n);

  press("clear", "[", "1", "nextField", "2", "nextField", "3", "nextField");
  assert.match(editor.issue.message, /höchstens drei Komponenten/);
  press("]", "=");
  assert.deepEqual(components(), [[1n, 1n], [2n, 1n], [3n, 1n]]);
  press("clear", "[", "3", "nextField", "]", "=");
  assert.match(editor.issue.message, /Fülle dieses Feld aus/);
  press("delete", "]", "=");
  exact(editor.result, 3n);
  press("clear", "[", "2", "+", "3", "]", "*", "4", "=");
  exact(editor.result, 20n);

  const basic = new FormulaEditor("grundlagen");
  press("clear", "[", "3", "nextField", "4", "]");
  basic.root = structuredClone(editor.root);
  basic.calculate();
  assert.match(basic.issue.message, /nicht freigegeben/);
});


test("Vektoren und Skalarprodukt werden unabhängig von der Eingabe einheitlich dargestellt", () => {
  const editor = new FormulaEditor();
  const press = (...keys) => keys.forEach(key => editor.press(key));
  press("[", "8", "nextField", "9", "]", "=");
  press("*", "[", "2", "nextField", "4", "]", "=");
  exact(editor.result, 52n);
  const columns = "\\begin{pmatrix}8\\\\9\\end{pmatrix}\\circ \\begin{pmatrix}2\\\\4\\end{pmatrix}";
  assert.equal(editor.render().tex, columns);
  assert.equal(editor.history[0].term, columns);
  editor.mode = "linear";
  assert.equal(editor.render().tex, "\\left(8;\\,9\\right)\\circ \\left(2;\\,4\\right)");
  press("delete", "2", "=");
  assert.deepEqual(Array.from(editor.result.vector, component => component.numerator), [16n, 18n]);
  assert.match(editor.render().tex, /\\cdot/);
});

test("Freigabeformat erhält BigInt, begrenzt Gestalt und Verweisgröße", () => {
  const big = fraction(100000000000000000001n, 300000000000000000002n);
  const original = { v: 1, mode: "matrix", result: ["value", packSharedNumber({matrix: [[big]]})] };
  const decoded = decodeSharedState("#v1=" + encodeSharedState(original));
  exact(unpackSharedNumber(decoded.result[1]).matrix[0][0], big.numerator, big.denominator);
  assert.equal(packSharedNumber({ approximation: 1.234567890123456 }), null);
  assert.throws(() => decodeSharedState("#v1=" + "a".repeat(2200)), /zu groß/);
  assert.throws(() => decodeSharedState("#v2=AAAA"), /gültigen/);
  for (const input of [["q","2","0"], ["m",[]], ["m",[[["q","1","1"]], []]], ["w","2147483648"], ["q","1".repeat(129),"1"]]) {
    assert.throws(() => unpackSharedNumber(input), /gültigen/);
  }
});
