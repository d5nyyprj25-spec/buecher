# Bücherregal

Private Web-App für gelesene Bücher: https://d5nyyprj25-spec.github.io/buecher/

- `index.html`: die ganze App. Bücher liegen in IndexedDB auf dem Gerät, optional zusätzlich im eigenen Worker.
- `literata.woff2`: Schrift (Lizenz in `literata-LICENSE.txt`).
- `klappentext-worker.js`: optionaler Cloudflare-Worker, mit dem DNB-Klappentexte als Text gespeichert werden.

## Woher Klappentext und Cover kommen

1. Google Books, Einzelabruf des Bands (die Suche lässt beides oft weg)
2. Klappentext: Deutsche Nationalbibliothek (eingebettet, mit Worker gespeichert); Cover: Open Library
3. Google Books, andere Ausgaben desselben Buchs
4. Klappentext: Open Library
5. Von Hand: Cover fotografieren, Rückseite mit „Text scannen“ einlesen
