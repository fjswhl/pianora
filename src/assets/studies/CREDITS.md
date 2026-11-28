# Catalog listening excerpts

Pianora rendered these excerpts from the catalog's published scores. The three BWV 846 endings use the same notes, piano and velocity. Only the timing changes.

| Score | Edition |
| --- | --- |
| Bach, Prelude in C major, BWV 846 | Mutopia Project, Shay Rojansky, Han-Wen Nienhuys, Tobias Erbsland and Javier Ruiz-Alma. Public-domain edition. |
| Bach, Invention in C major, BWV 772 | Mutopia Project, Jeff Covey. Excerpts from this edition are available under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). |
| Mozart, Sonata K. 545, Allegro | Mutopia Project, Alejandro Sierra. Excerpts from this edition are available under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). |
| Satie, Gymnopédie No. 1 | Mutopia Project, Evin Robertson. Public-domain edition. |
| Lune Miniature | Pianora, original score. |

The catalog score IDs and inclusive printed bar numbers are in catalog/studies.json. To reproduce the recordings, export the original-score MIDI for each piece, name the files after their catalog IDs, then run node scripts/render-catalog-studies.mjs followed by the MIDI directory path. The renderer uses the project's Abbey Steinway D soundfont and ffmpeg.
