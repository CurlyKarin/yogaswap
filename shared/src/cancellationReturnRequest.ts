import {
  addUserUniqueCaseInsensitive,
  includesUserCaseInsensitive,
  removeUserCaseInsensitive,
} from "./cancellationSwapCutoff";

/**
 * Rückkehr-Anfrage (#453): Person bleibt rechtzeitig abgesagt (`cancelledParticipants`)
 * und steht zusätzlich auf der Warteliste. Kein pending Swap.
 * Normale Warteliste = nur `waitlist`, nicht in `cancelledParticipants`.
 */
export function isCancellationReturnRequest(
  user: string,
  cancelledParticipants: string[] | undefined,
  waitlist: string[] | undefined,
): boolean {
  return (
    includesUserCaseInsensitive(cancelledParticipants, user) &&
    includesUserCaseInsensitive(waitlist, user)
  );
}

/**
 * Neue Rückkehr-Anfrage: hinter schon wartende Rückkehren (FIFO),
 * vor normalen Tauschanfragen. Bereits vorhandene Position derselben Person wird ersetzt.
 */
export function placeCancellationReturnRequest(
  waitlist: string[] | undefined,
  cancelledParticipants: string[] | undefined,
  user: string,
): string[] {
  const without = removeUserCaseInsensitive(waitlist ?? [], user);
  const returners: string[] = [];
  const normal: string[] = [];
  for (const entry of without) {
    if (includesUserCaseInsensitive(cancelledParticipants, entry)) returners.push(entry);
    else normal.push(entry);
  }
  return [...returners, user, ...normal];
}

/** Staff- oder Auto-Übernahme: RC aufheben und von der Warteliste nehmen. */
export function listsAfterReturnReinstatement(input: {
  user: string;
  cancelledParticipants?: string[];
  waitlist?: string[];
  swapped?: string[];
  onStem: boolean;
}): { cancelledParticipants: string[]; waitlist: string[]; swapped: string[] } {
  const cancelledParticipants = removeUserCaseInsensitive(
    input.cancelledParticipants ?? [],
    input.user,
  );
  const waitlist = removeUserCaseInsensitive(input.waitlist ?? [], input.user);
  const swapped = input.onStem
    ? [...(input.swapped ?? [])]
    : addUserUniqueCaseInsensitive(input.swapped ?? [], input.user);
  return { cancelledParticipants, waitlist, swapped };
}
