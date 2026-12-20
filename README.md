<!--
version: 0.1.0
language: de
author: Martin Lommatzsch
mode: Presentation
comment: Wissenschaftlicher Taschenrechner mit TeX-Formeleditor für Aufgaben im Mathematikunterricht mit LiaScript.

script: ./vendor/katex-0.17.0/lia-katex.js
        ./calculator.js
link: ./vendor/katex-0.17.0/katex.min.css
      ./calculator.css

@calculator.with: @calculator_(@uid,@0,@1)
@calculator: @calculator_(@uid,standard,wissenschaftlich)

@calculator_
<span class="lia-calculator" data-uid="@0" data-task="@1" data-profile="@2">
  <button class="lia-calculator-launcher" type="button" aria-label="Taschenrechner" aria-expanded="false"><span class="lia-calculator-icon" aria-hidden="true"></span></button>
</span>
@end
-->

# lia-calculator

Ein verschiebbarer Taschenrechner für LiaScript-Aufgaben. Jede Aufgabe hat ihren eigenen Rechenstand.

- Das Rechner-Icon neben der Aufgabe öffnet das Fenster. Ein weiterer Klick oder das Minus in der Titelleiste minimiert es.
- Mit `↵` berechnest du den Term. Die orange Raute `◆` oder gehaltenes Shift aktiviert die Zweitbelegung.
- Scrolle in der Anzeige nach oben, um frühere Rechnungen zu sehen. Tippe auf einen Eintrag, um den Term weiterzubearbeiten.

**Ergebnis ins Antwortfeld übernehmen.** Berechne den Term mit `↵` und tippe unten links auf die Übergabetaste ![Vier abgerundete Ecken mit einem Punkt](./uebergabetaste.png). Der Rechner klappt zusammen. Tippe auf das gewünschte Antwortfeld auf derselben Folie, um das letzte berechnete Ergebnis einzutragen. Wähle anschließend „Prüfen“ wie gewohnt.

Mit der Tastatur wählst du das Feld per Tab oder Umschalt+Tab und übernimmst mit Enter. Mit „Abbrechen“ oder Escape beendest du die Auswahl.

$(2+3)\cdot4=$ [[ 20 ]] @calculator

Gib das Ergebnis als Bruch ein.

$\sqrt{\frac{9}{16}}=$ [[ 3/4 ]] @calculator

## Rechenmodi

Wähle den Rechenmodus über `☰`. In „Berechnungen“ führt „Skalar“ zu den Vektor- und Matrixtasten. Winkeleinheit und Ergebnisformat stellst du oben in der Anzeige um.

- **Berechnungen** mit Brüchen, Wurzeln, Potenzen, Trigonometrie, Logarithmen, Ableitungen und Integralen
- **Zahlen und Algebra** mit komplexen Zahlen, Basis-N, Vektoren und Matrizen
- **Gleichungen und Funktionen** mit Gleichungssystemen und Polynomgleichungen sowie den Modi „Ungleichungen“, „Verhältnisse“ und „Rechnungen prüfen“
- **Daten** mit Statistik, Verteilungen, Wertetabellen und Tabellenkalkulation

Wähle Grad und berechne den Sinus. Mit `◆` erreichst du auf derselben Taste den Arkussinus.

$\sin(30^\circ)=$ [[ 1/2 ]] @calculator.with(winkel-01,wissenschaftlich)

Wähle „Vektoren“ und berechne das Skalarprodukt.

$(1;\,2)\circ(3;\,4)=$ [[ 11 ]] @calculator.with(vektor-skalarprodukt,wissenschaftlich)

Die „Hilfe“ im Menü zeigt Beispiele und Eingabegrenzen zum gewählten Modus. Über „Rechenstand teilen“ erzeugst du einen Link für den Term, das Ergebnis oder beides.

## Einbinden

Importiere die README im Kurskopf. Ersetze den Beispielpfad durch die URL des Templates.

```markdown
import: https://kurs.example.org/lia-calculator/v0.1.0/README.md
```

Setze das Makro direkt hinter das Antwortfeld.

```markdown
$(2+3)\cdot4=$ [[ 20 ]] @calculator
```

`@calculator` öffnet den wissenschaftlichen Rechner. `@calculator.with(aufgabe-07,grundlagen)` bietet nur Grundrechenarten, Brüche und Klammern.

$18\mathbin{:}3=$ [[ 6 ]] @calculator.with(aufgabe-07,grundlagen)

**Version 0.1.0.** Lege alle Template-Dateien gemeinsam unter demselben Versionspfad ab. Die Rechenkernprüfungen startest du mit `node --test tests/release.test.cjs`.

Die TeX-Darstellung nutzt [KaTeX 0.17.0](https://github.com/KaTeX/KaTeX/releases/tag/v0.17.0) ([Lizenz](./vendor/katex-0.17.0/LICENSE)). Die Referenzdaten für Konstanten und Umrechnungen stammen aus [CODATA 2010](https://physics.nist.gov/cuu/Constants/ArchiveASCII/allascii_2010.txt) und [NIST SP 811](https://www.nist.gov/pml/special-publication-811/nist-guide-si-appendix-b-conversion-factors/nist-guide-si-appendix-b8).
