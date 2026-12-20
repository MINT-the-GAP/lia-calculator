// Compatibility module for course headers that still load the original editor script.
// The current calculator entry point includes its own editor.
(() => {
  const formulaKey = Symbol.for("lia-calculator.formula");
  if (document[formulaKey]) return;

  const precedence = { "+": 1, "-": 1, "*": 2, "/": 2 };
  const texSymbols = { "+": "+", "-": "-", "*": "\\cdot", "/": "\\mathbin{:}", ".": "{,}" };
  const displayDigits = 15;
  const maxPowerDigits = 10000n;

  const isOperator = item => typeof item === "string" && Object.hasOwn(precedence, item);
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

  function approximate(number, at) {
    if (!Number.isFinite(number)) throw new FormulaError("Ergebnis außerhalb des Rechenbereichs", at);
    return { approximation: number };
  }

  function asNumber(value, at) {
    if (!isExact(value)) return value.approximation;

    const number = Number(formatDecimal(value));
    if (!Number.isFinite(number) || (number === 0 && value.numerator !== 0n)) {
      throw new FormulaError("Wert außerhalb des Rechenbereichs für Näherungen", at);
    }
    return number;
  }

  function isZero(value) {
    return isExact(value) ? value.numerator === 0n : value.approximation === 0;
  }

  function applyOperator(operator, left, right, at) {
    if (operator === "/" && isZero(right)) throw new FormulaError("Division durch 0", at);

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

  function integerPower(base, exponent, at) {
    if (isZero(base)) {
      if (exponent === 0n) throw new FormulaError("0 hoch 0 ist undefiniert", at);
      if (exponent < 0n) throw new FormulaError("Division durch 0", at);
      return fraction(0n);
    }
    if (exponent === 0n) return fraction(1n);
    if (!isExact(base)) return approximate(base.approximation ** Number(exponent), at);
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

  function rootValue(value, degree, at) {
    const negative = isExact(value) ? value.numerator < 0n : value.approximation < 0;
    if (negative && degree % 2n === 0n) {
      throw new FormulaError("Gerade Wurzel aus einer negativen Zahl", at);
    }

    if (isExact(value)) {
      const n = perfectRoot(absolute(value.numerator), degree);
      const d = perfectRoot(value.denominator, degree);
      if (n !== null && d !== null) return fraction(negative ? -n : n, d);
    }

    const root = Math.abs(asNumber(value, at)) ** (1 / Number(degree));
    return approximate(negative ? -root : root, at);
  }

  function powerValue(base, exponent, baseAt, exponentAt) {
    if (isExact(exponent)) {
      if (exponent.denominator === 1n) return integerPower(base, exponent.numerator, exponentAt);
      return integerPower(rootValue(base, exponent.denominator, baseAt), exponent.numerator, exponentAt);
    }
    const value = asNumber(base, baseAt);
    if (value < 0) throw new FormulaError("Potenz mit negativem Grundwert", baseAt);
    if (value === 0 && exponent.approximation <= 0) {
      throw new FormulaError(exponent.approximation === 0 ? "0 hoch 0 ist undefiniert" : "Division durch 0", baseAt);
    }
    return approximate(value ** exponent.approximation, exponentAt);
  }

  class Parser {
    constructor(row) {
      this.row = row;
      this.offset = 0;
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
        const explicit = isOperator(next);
        // As on a scientific calculator, a juxtaposed factor binds more tightly than division.
        const level = explicit ? precedence[next] : isNode(next) || isNumberPart(next) ? 3 : 0;
        if (level < minimum) break;

        if (explicit) this.offset++;
        const right = this.expression(level + 1);
        left = { kind: "binary", operator: explicit ? next : "*", left, right, at: left.at };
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

  function evaluateRow(row) {
    return evaluate(new Parser(row).parse());
  }

  function evaluate({ kind, at, operator, operand, left, right, node, text }) {
    if (kind === "number") return decimalFraction(text);
    if (kind === "binary") return applyOperator(operator, evaluate(left), evaluate(right), right.at);
    if (kind === "unary") {
      const value = evaluate(operand);
      if (operator === "+") return value;
      return isExact(value) ? { ...value, numerator: -value.numerator } : { approximation: -value.approximation };
    }
    if (node.kind === "value") return node.value;

    const [first, second] = node.fields;
    const value = evaluateRow(first);
    switch (node.kind) {
      case "group":
        if (!node.closed) throw new FormulaError("Schließende Klammer fehlt", position(first, first.items.length));
        return value;
      case "fraction":
        return applyOperator("/", value, evaluateRow(second), position(second));
      case "power":
        return powerValue(value, evaluateRow(second), position(first), position(second));
      case "root":
        return rootValue(value, 2n, position(first));
      case "indexedRoot":
        if (!isExact(value) || value.denominator !== 1n || value.numerator < 2n) {
          throw new FormulaError("Der Wurzelindex muss eine ganze Zahl ab 2 sein", position(first));
        }
        return rootValue(evaluateRow(second), value.numerator, position(second));
      default:
        throw new FormulaError("Unbekannte Formel", at);
    }
  }

  function numberTex(text) {
    const [mantissa, exponent] = text.split("e");
    const value = mantissa.replace(".", "{,}");
    return exponent === undefined ? value : value + "\\cdot 10^{" + exponent + "}";
  }

  function formatValue(value, mode, resultMode) {
    if (!isExact(value)) {
      const decimal = Number(value.approximation.toPrecision(displayDigits)).toString().replace("e+", "e");
      return { tex: numberTex(decimal), rounded: true };
    }
    const { numerator, denominator } = value;
    if (resultMode === "fraction") {
      if (denominator === 1n) return { tex: numerator.toString(), rounded: false };

      const sign = numerator < 0n ? "-" : "";
      const n = absolute(numerator).toString();
      const d = denominator.toString();
      const div = mode === "linear" ? n + "\\mathbin{:}" + d : "\\frac{" + n + "}{" + d + "}";
      return { tex: sign + div, rounded: false };
    }
    const text = formatDecimal(value);
    const rounded = decimalFraction(text);
    return {
      tex: numberTex(text),
      rounded: rounded.numerator !== numerator || rounded.denominator !== denominator,
    };
  }

  const parentheses = tex => "\\left(" + tex + "\\right)";
  const isSimple = row => row.items.length === 0 || row.items.every(isNumberPart) ||
    (row.items.length === 1 && row.items[0].kind !== "power" && row.items[0].kind !== "value");

  class FormulaEditor {
    constructor() {
      this.mode = "natural";
      this.resultMode = "fraction";
      this.clear();
    }

    clear() {
      this.root = newRow(null);
      this.cursor = position(this.root);
      this.result = null;
      this.issue = null;
    }

    press(key) {
      if (key === "clear") {
        this.clear();
        return;
      }
      if (key === "=") {
        this.calculate();
        return;
      }
      if (key.startsWith("Arrow")) {
        this.move(key);
        return;
      }

      if (this.result) {
        if (isOperator(key) || key === "power" || key === "fraction") {
          const value = this.result;
          this.clear();
          this.insert({ kind: "value", value });
        } else if (key === "delete" || key === ")") {
          this.result = null;
        } else {
          this.clear();
        }
      }
      this.issue = null;

      if (key === "delete") this.backspace();
      else if (key === ")") this.closeGroup();
      else if (key === "(") this.insertTemplate("group");
      else if (["fraction", "power", "root", "indexedRoot"].includes(key)) this.insertTemplate(key);
      else if (isNumberPart(key)) this.insertNumber(key);
      else if (isOperator(key)) this.insertOperator(key);
    }

    insert(item) {
      const { row, offset } = this.cursor;
      row.items.splice(offset, 0, item);
      this.cursor = position(row, offset + 1);
    }

    precedingNumberStart(row, offset) {
      while (offset > 0 && isNumberPart(row.items[offset - 1])) offset--;
      return offset;
    }

    insertNumber(key) {
      const { row, offset } = this.cursor;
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

    insertTemplate(kind) {
      const { row, offset } = this.cursor;
      const template = { kind, parent: row, fields: [] };
      const pair = kind === "fraction" || kind === "power" || kind === "indexedRoot";
      template.fields = Array.from({ length: pair ? 2 : 1 }, () => newRow(template));
      if (kind === "group") template.closed = false;

      let start = offset;
      const [first, second] = template.fields;
      if (kind === "fraction" || kind === "power") {
        const preceding = row.items[offset - 1];
        if (isNode(preceding)) start--;
        else start = this.precedingNumberStart(row, offset);
      }

      first.items = row.items.splice(start, offset - start, template);
      for (const child of first.items) {
        if (isNode(child) && child.fields) child.parent = first;
      }
      this.cursor = position(first.items.length && second ? second : first);
    }

    closeGroup() {
      let { row, offset } = this.cursor;
      const adjacent = row.items[offset - 1];
      let group = adjacent?.kind === "group" && !adjacent.closed ? adjacent : null;
      while (!group && row.owner) {
        const owner = row.owner;
        if (owner.kind === "group" && !owner.closed) group = owner;
        row = owner.parent;
      }

      if (!group) {
        this.issue = new FormulaError("Keine offene Klammer", this.cursor);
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

      if (owner.fields.every(field => field.items.length === 0)) {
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
      visit(this.root);
      const current = positions.findIndex(at => at.row === this.cursor.row && at.offset === this.cursor.offset);
      const next = positions[current + (key === "ArrowLeft" ? -1 : 1)];
      if (next) this.setCursor(next);
    }

    moveVertical(up) {
      let { row, offset } = this.cursor;
      while (row.owner) {
        const owner = row.owner;
        if (owner.fields.length === 2) {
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

    calculate() {
      this.issue = null;
      try {
        this.result = evaluateRow(this.root);
      } catch (issue) {
        if (!(issue instanceof FormulaError)) throw issue;
        this.result = null;
        this.issue = issue;
        this.cursor = issue.at;
      }
    }

    resultTex() {
      if (!this.result) return "";
      const { tex, rounded } = formatValue(this.result, this.mode, this.resultMode);
      return (rounded ? "\\approx " : "") + tex;
    }

    render(anchors = false) {
      const points = [];
      const linear = this.mode === "linear";
      const anchor = (row, offset) => {
        if (!anchors) return "";
        points.push(position(row, offset));
        const color = points.length.toString(16).padStart(6, "0");
        return "\\textcolor{#" + color + "}{\\kern0pt}";
      };
      const rowTex = (row, empty = "\\Box") => {
        let tex = anchor(row, 0);
        row.items.forEach((item, index) => {
          tex += itemTex(item) + anchor(row, index + 1);
        });
        return row.items.length ? tex : tex + empty;
      };
      const enclosed = (row, tex) => isSimple(row) ? tex : parentheses(tex);
      const itemTex = item => {
        if (!isNode(item)) return texSymbols[item] ?? item;
        if (item.kind === "value") {
          const tex = formatValue(item.value, this.mode, this.resultMode).tex;
          return linear && isExact(item.value) && item.value.denominator !== 1n && this.resultMode === "fraction"
            ? parentheses(tex)
            : tex;
        }

        const [first, second] = item.fields;
        const a = rowTex(first);
        switch (item.kind) {
          case "group": return "\\left(" + a + (item.closed ? "\\right)" : "\\right.");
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
      return { tex: rowTex(this.root, "0"), points };
    }
  }

  document[formulaKey] = { FormulaEditor, texSymbols };
})();
