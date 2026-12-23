# Kurzfristige Absage ohne Tausch (#167)

## Begriffe (nur Doku)

| Kürzel | Bedeutung |
|--------|-----------|
| **SN** | Short notice — kurzfristige Absage (im Cutoff-Fenster); Feld `shortNoticeCancellations` |
| **RC** | Regular cancellation — rechtzeitige Absage (vor Cutoff); nur aus `participants`, nicht in SN |

## Studio-Einstellung

- `cancellationSwapCutoffMinutesBeforeStart` (Default: **60**)
- `0` deaktiviert den Kurzfrist-Cutoff (keine automatische SN-Setzung, kein Cutoff-Block)
- Vergleich: Kursbeginn = `date` + `course.time` (lokal, wie `buildCourseOccurrenceLocal`)

## Datenmodell (Variante B)

`CourseDateOverride.shortNoticeCancellations`: Nicknames mit **kurzfristiger** Absage.

- Nutzer **bleibt** in der effektiven Belegung (`participants` bzw. Stamm ⊕ `swapped`); Slot bleibt belegt, kein Nachrücken.
- **Reingetauschte:** bleiben in `swapped` und zusätzlich in `shortNoticeCancellations` (#376).
- **Rechtzeitige (RC) Absage:** aus der Belegung raus (`cancelledParticipants` / nicht mehr im effektiven Roster) — Tausch weiter möglich (auch wenn das Cutoff-Fenster später erreicht wird). RC erscheint für Studio unter „Abgesagt“ (#371); SN erscheint dort **nicht**.

## UI (Kurskachel)

- SN: Chip in der **Teilnehmerliste** mit `short-notice` (blass rot + durchgestrichen; eigen = kräftig rot). Aria-Label: „kurzfristig abgesagt, Platz bleibt belegt“ — bewusst anders als RC („rechtzeitig abgesagt“ / Zeile **Abgesagt**).
- Nicht in der Zeile „Abgesagt“ (nur RC).
- Im Cutoff am Ziel: Aktion „kurzfristig absagen“ setzt SN (Platz bleibt); erneutes Tippen nimmt SN zurück. Außerhalb Cutoff: Full-Cancel entfernt Person aus `swapped` **und** aus `shortNoticeCancellations` (#462), damit kein hängendes SN den Slot blockiert.

## SN-Rücknahme (Produktentscheidung)

**Kurzfristige Absage kann jederzeit zurückgenommen werden** — auch im Cutoff.

- Aktion: Eintrag aus `shortNoticeCancellations` entfernen; `participants` **unverändert** (Platz war ohnehin belegt).
- UI: Button **„Absage zurücknehmen“** bei SN immer sichtbar.
- **Kein** neuer Tausch vom Termin, solange die Person im Cutoff noch normal eingetragen ist und kein RC-Fall vorliegt (weiter `createSwap`-Sperre im Cutoff).

## RC-Rücknahme (rechtzeitig abgesagt)

RC-Rücknahme ist möglich (auch im Cutoff), wenn danach noch Platz bis `maxCapacity` frei ist. Die Cutoff-Prüfung lässt diese Rücknahme zu. Liegt die Belegung danach über `maxCapacity`, blockt `updateOverride`. Vor dem Ausführen erscheint ein Bestätigungsdialog.

| Szenario | Verhalten |
|--------|-----------|
| RC + **pending** Swaps vorhanden | Warnung; bei Bestätigung werden pending Swaps vom Ursprung gelöscht (Anspruch auf Ersatz erlischt) |
| RC + **keine** Swaps | Warnung; bei Bestätigung Rücknahme der Absage |
| RC + **aktiver zukünftiger** Swap | Warnung; bei Bestätigung wird der aktive Swap aufgehoben |
| RC + **aktiver** Swap vom Ursprung | Rücknahme und Anfrage auf Rücknahme sind gesperrt, solange der erfüllte Tausch von diesem Termin besteht (#453, #479). Ist das Ziel schon vorbei, fehlen am Ursprung die Aktionsbuttons; Abbrechen lehnt die API ab. Die Statuszeile bleibt. |
| RC + **kein Platz** bis `maxCapacity` (#453) | Person bleibt in `cancelledParticipants` und kommt zusätzlich vorn auf `waitlist` (vor normalen Tauschanfragen, untereinander FIFO). Kein pending Swap. Offene Tausche bleiben, bis die Person wirklich zurück ist. Chip in der Warteliste: rot durchgestrichen, „abgesagt, Anfrage auf Rücknahme“. Auch im Cutoff anlegbar. Für Kursleitung im Kartenfuß: „abgesagt, Anfrage auf Rücknahme“ statt „noch ohne Anfrage“. |
| RC + Anfrage auf Rücknahme steht | Roter Button **„Anfrage zurückziehen“** steht an der Stelle von **„Absage zurücknehmen“**, auch vor dem Cutoff. Er nimmt nur den Wartelisten-Eintrag zurück. Die Absage und offene Tausche bleiben. **„Absage zurücknehmen“** erscheint wieder, sobald die Anfrage weg ist. |

Außerhalb des Cutoff rückt so eine Anfrage automatisch nach, sobald der nächste Platz (Namen + Gäste) noch in `maxCapacity` passt — auch in der Überbelegung, auch wenn der Platz durch weniger Gäste frei wird, und auch innerhalb eines längeren persönlichen Zeitpuffers. Sie steht vor der normalen Warteliste. Der persönliche Puffer gilt weiter für normale Wartelisten-Anfragen. Normale Tauschanfragen rücken weiter nur unter `capacity` nach. Im Cutoff bleibt der Eintrag liegen (wird nicht wie eine normale Warteliste bereinigt) und rückt nicht automatisch; Kursleitung kann ihn bewusst übernehmen (#427), auch mit Cutoff-Bestätigung. Die Übernahme hebt die RC auf und löscht Tausche von diesem Ursprung. Besteht von diesem Ursprung noch ein erfüllter Tausch, lehnt die Übernahme die Rückkehr-Anfrage ab (#479). SN bleibt davon unberührt: der Platz ist weiter belegt, Rücknahme wie bisher ohne Warteliste.

## Abgrenzung

| Thema | Feld / Logik |
|--------|----------------|
| Welche Zieltermine wählbar sind | Rollkurse: `minOffsetDays` / `maxOffsetDays`. Kursblöcke: Zukunftstermine bis inklusivem `seriesEndDate` (#296). |
| Ob kurz vor Start noch getauscht werden darf | `cancellationSwapCutoffMinutesBeforeStart` |

## Pending-Aufräumen

Beim Laden (`getSwaps`, `getSwapsByStatus`): `pending`-Swaps, deren **Ursprung** im Cutoff liegt, werden entfernt und Wartelisten am Ziel bereinigt (`swapCutoffReconcile`). Ausnahme: die Person ist am Ursprung rechtzeitig abgesagt (`cancelledParticipants`). Dann bleibt der Tausch und der Platz auf der Ziel-Warteliste — der Anspruch auf Ersatz erlischt erst mit der echten Rücknahme.

**Ziel im Cutoff:** keine neuen Tauschanfragen oder Wartelisten-Einträge (UI `getAvailableDates`/`getWaitlistDates`, `requestSwap`/`confirmSwap`, API `createSwap`) — konsistent mit `processPromotions`, das in diesem Fenster nicht nachrückt.

Bei kurzfristiger Absage am Ursprung: dieselbe Bereinigung in der App (`cleanupPendingSwapsFromOrigin`).

Sobald von einem Ursprung ein aktiver Tausch besteht, sind weitere Tauschanfragen von diesem Termin gesperrt (`createSwap`, `requestSwap`). Wird ein Tausch aktiv, löscht das Backend die übrigen pending Anfragen vom selben Ursprung und nimmt die Person von den zugehörigen Wartelisten. Abbrechen einer offenen Anfrage löscht keinen erfüllten Tausch und schreibt ein bereits stattgefundenes Ziel nicht um.

## UI

- Kurzfristig abgesagte: Chip-Klasse `short-notice` (analog `swapped`).
- Validierung: UI + Backend (`createSwap`, `updateOverride`).
