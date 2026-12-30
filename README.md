# Bücherregal

Private Web-App für gelesene Bücher: https://d5nyyprj25-spec.github.io/buecher/

- `index.html`: die ganze App. Bücher liegen in IndexedDB auf dem Gerät, optional zusätzlich im eigenen Worker.
- `archivo.woff2`, `literata.woff2`: Schriften für Oberfläche und Buchtexte (Lizenzen in den Dateien `…-LICENSE.txt`).
- `qr.mjs`: erzeugt den QR-Code ([uqr](https://github.com/unjs/uqr), Lizenz in `qr-LICENSE.txt`).
- Neue Version: in `index.html` oben in `NEWS` einen Eintrag ergänzen (`neu` und/oder `fix`) und den ältesten entfernen. Daraus kommen die Versionsnummer und das Fenster „Das ist neu“, das jeder nach dem Update einmal sieht.
- `scanner/`: Barcode-Erkennung ([barcode-detector](https://github.com/Sec-ant/barcode-detector) 3.0.8 und [zxing-wasm](https://github.com/Sec-ant/zxing-wasm) 2.2.4, unverändert aus npm, Lizenz in `scanner/LICENSE.txt`). Bei einer neuen Version auch die Dateinamen ändern, `sw.js` speichert sie dauerhaft.
- `sw.js`: lässt die App ohne Internet starten.
- `worker.js`: Cloudflare-Worker für „Geräte verbinden“, „Regal teilen“ und speicherbare DNB-Klappentexte.

## Worker einrichten

Bereits eingerichtet: Worker `buecher-sync` mit D1-Datenbank `buecher` (Speicherort EU). Nach Änderungen an `worker.js` muss der Code bei Cloudflare neu bereitgestellt werden. Zum Neuaufsetzen:

1. Cloudflare: D1-Datenbank anlegen, z. B. `buecher`. Tabellen legt der Worker selbst an.
2. Neuen Worker anlegen, Inhalt durch `worker.js` ersetzen, bereitstellen.
3. Beim Worker unter „Bindings“ die D1-Datenbank mit dem Namen `DB` hinzufügen.
4. Empfohlen: eine Rate-Limit-Bindung mit dem Namen `LIMIT` (200 Anfragen pro 60 Sekunden). Sie bremst Massenanfragen.
5. Adresse des Workers in `index.html` bei `const SERVER` eintragen. Zum Testen reicht der Admin-Bereich der App (fünfmal auf die Versionsnummer tippen).

Jedes Regal gehört zu einem zufälligen Sync-Code. Auf dem Server liegt nur dessen Hash. „Sync-Code erneuern“ zieht das Regal auf einen neuen Code um und trennt alle anderen Geräte. Jedes geteilte Regal und die Wunschliste haben einen eigenen Link. Er liefert nur die Bücher dieses Regals, ohne Notizen, Lesedatum und ISBN. Die Zuordnung steht am Buch (`lists`, beim ersten Regal `shared`), Namen und Links liegen auf dem Server. Geschenk-Reservierungen (Tabelle `gifts`) liefert der Server nur über den Ansehen-Link, nie an das eigene Regal.

## Woher Klappentext und Cover kommen

1. Google Books, Einzelabruf des Bands (die Suche lässt beides oft weg)
2. Klappentext: Deutsche Nationalbibliothek (eingebettet, mit Worker gespeichert); Cover: Open Library
3. Google Books, andere Ausgaben desselben Buchs
4. Klappentext: Open Library

Seitenzahl: Deutsche Nationalbibliothek (exakte Ausgabe), dann Google Books, dann Open Library.

Genre: Kategorien von Google und Angaben der Deutschen Nationalbibliothek, zugeordnet über die Tabelle `GENRES` in `index.html`.

Sonst von Hand: Cover fotografieren, Rückseite mit „Text scannen“ einlesen

## Deko im Regal

In der Ansicht „Buchrücken“ stellt `decorate()` höchstens ein Stück pro Brett dazu. Verschobene oder getauschte Stücke stehen pro Gerät in `place` (localStorage). Welche Stücke zu sehen sind, bestimmt `season()` nach dem Datum, und zwar nur zu vier Festen: Weihnachten (1. Dezember bis 6. Januar, zusätzlich mit Schnee), Frühlingsanfang (17. bis 26. März), Ostern (Palmsonntag bis Ostermontag, geht vor) und Halloween (24. Oktober bis 1. November). Jedes Fest hat eine eigene Girlande. Die Bilder in `deko/` sind selbst modelliert und in dreifacher Größe gespeichert, `DEKO` enthält die Breite im Regal und die Bildhöhe in Pixeln. Bilder mit `-zu` zeigen nur die geschlossenen Augen und liegen beim Blinzeln darüber. Bewegt wird nur, was gerade zu sehen ist.
