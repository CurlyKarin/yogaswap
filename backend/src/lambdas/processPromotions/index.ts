import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import {
  DeleteItemCommand,
  GetItemCommand,
  PutItemCommand,
  QueryCommand,
  UpdateItemCommand,
} from "@aws-sdk/client-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import {
  Swap,
  CourseDateOverride,
  Course,
  buildCourseOccurrenceLocal,
  canPromoteFromWaitlist,
  hasBookingCapacity,
  isCancellationReturnRequest,
  listIncludesAnyUserRef,
  listsAfterReturnReinstatement,
  resolveCancellationSwapCutoffMinutes,
  resolveEffectiveTermOccupancy,
  resolveStemForDate,
  resolveWaitlistNoPromoteWithinMinutes,
  withRegularCancellation,
  type ParticipantProfile,
} from "@yogaswap/shared";
import { getTenantContext } from "../shared/tenantContext";
import { resolveAppBaseUrlForTenant } from "../shared/appBaseUrl";
import { dynamoClient } from "../shared/dynamoClient";
import { queryCourseEnrollments } from "../shared/courseEnrollmentDynamo";
import { mapOverrideItem } from "../shared/overrideDynamo";
import { loadTenantSettings } from "../shared/tenantSettingsLoader";
import { notifyParticipantAbsenceWithdrawn } from "../shared/notifications/termAbsenceNotifications";
import { notifyWaitlistPromotion } from "../shared/notifications/waitlistPromotionNotification";
import { resolveParticipantRefAliases } from "../shared/participantResolver";
import { userHasActiveSwapFromOrigin } from "../shared/originSwapReturnGuard";
import { dynamoItemToSwap } from "../shared/swapDynamo";

const client = dynamoClient;

const DEFAULT_NO_AUTOMATION_MINUTES = 60;

function normalized(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function includesUserCaseInsensitive(values: string[] | undefined, user: string): boolean {
  if (!values) return false;
  const target = normalized(user);
  return values.some((entry) => normalized(entry) === target);
}

function removeUserCaseInsensitive(values: string[] | undefined, user: string): string[] {
  if (!values) return [];
  const target = normalized(user);
  return values.filter((entry) => normalized(entry) !== target);
}

function addUserUniqueCaseInsensitive(values: string[] | undefined, user: string): string[] {
  const base = values ?? [];
  if (includesUserCaseInsensitive(base, user)) return base;
  return [...base, user];
}

/** True, wenn Kursbeginn mindestens `bufferMinutes` nach `now` liegt (Lokalzeit via TZ). */
function isCourseInFuture(
  courseDate: string,
  courseTime: string,
  now: Date,
  bufferMinutes: number,
): boolean {
  const courseStart = buildCourseOccurrenceLocal(courseDate, courseTime);
  if (!courseStart) {
    console.error("Error parsing course date/time:", { courseDate, courseTime });
    return false;
  }
  const bufferTime = new Date(now.getTime() + bufferMinutes * 60 * 1000);
  return courseStart >= bufferTime;
}

function coerceWaitlistBufferMinutes(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return undefined;
}

async function resolveEffectiveWaitlistBufferMinutes(
  tenantId: string,
  candidate: string,
  studioCutoffMinutes: number,
  cache: Map<string, number>,
): Promise<number> {
  const cacheKey = normalized(candidate);
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;

  let personalMinutes: number | undefined;
  const participantsTable = process.env.PARTICIPANTS_TABLE;
  if (participantsTable) {
    try {
      const profileResp = await client.send(
        new GetItemCommand({
          TableName: participantsTable,
          Key: {
            tenantId: { S: tenantId },
            userId: { S: candidate },
          },
          ConsistentRead: true,
        }),
      );
      if (profileResp.Item) {
        const profile = unmarshall(profileResp.Item) as ParticipantProfile;
        personalMinutes = coerceWaitlistBufferMinutes(
          profile.settings?.waitlistNoPromoteWithinMinutes,
        );
      }
    } catch (err) {
      console.warn("waitlist personal buffer lookup failed", {
        tenantId,
        candidate,
        error: err,
      });
    }
  }

  const effectiveBuffer = resolveWaitlistNoPromoteWithinMinutes(
    personalMinutes,
    studioCutoffMinutes,
  );
  cache.set(cacheKey, effectiveBuffer);
  console.log("waitlist personal buffer resolved", {
    candidate,
    personalMinutes: personalMinutes ?? null,
    studioCutoff: studioCutoffMinutes,
    effectiveBuffer,
    tz: process.env.TZ ?? null,
  });
  return effectiveBuffer;
}

async function deletePendingSwap(tenantId: string, swap: Swap): Promise<void> {
  const participantId = swap.participantId;
  if (!participantId || !process.env.SWAPS_TABLE) return;
  const swapId = `${swap.fromDate}_${swap.fromCourseId}_${swap.toDate}_${swap.toCourseId}`;
  const user_swapId = `${participantId}#${swapId}`;
  await client.send(
    new DeleteItemCommand({
      TableName: process.env.SWAPS_TABLE,
      Key: {
        tenantId: { S: tenantId },
        user_swapId: { S: user_swapId },
      },
    }),
  );
}

/**
 * #438: Sobald der (persönliche) Nachrück-Puffer unterschritten ist, Warteliste und
 * pending Swap entfernen — kein „hängengebliebener“ Eintrag ohne Nachrückchance.
 */
async function expireWaitlistEntriesPastBuffer(params: {
  tenantId: string;
  overrides: CourseDateOverride[];
  courses: Course[];
  pendingSwaps: Swap[];
  now: Date;
  studioCutoffMinutes: number;
}): Promise<{ expiredCount: number; pendingSwaps: Swap[] }> {
  const { tenantId, overrides, courses, now, studioCutoffMinutes } = params;
  let pendingSwaps = [...params.pendingSwaps];
  let expiredCount = 0;
  const personalBufferCache = new Map<string, number>();

  for (const override of overrides) {
    const waitlist = override.waitlist ?? [];
    if (waitlist.length === 0) continue;
    const overrideCourse = courses.find((c) => c.id === override.courseId);
    if (!overrideCourse) continue;

    let nextWaitlist = [...waitlist];
    for (const candidate of waitlist) {
      // #453: Rückkehr-Anfrage bleibt auch im Cutoff liegen (Staff-Übernahme).
      if (includesUserCaseInsensitive(override.cancelledParticipants, candidate)) {
        continue;
      }
      const effectiveBuffer = await resolveEffectiveWaitlistBufferMinutes(
        tenantId,
        candidate,
        studioCutoffMinutes,
        personalBufferCache,
      );
      if (isCourseInFuture(override.date, overrideCourse.time, now, effectiveBuffer)) {
        continue;
      }

      const match = pendingSwaps.find(
        (s) =>
          normalized(s.participantId) === normalized(candidate) &&
          s.toCourseId === override.courseId &&
          s.toDate === override.date,
      );
      if (match) {
        await deletePendingSwap(tenantId, match);
        pendingSwaps = pendingSwaps.filter(
          (s) =>
            !(
              normalized(s.participantId) === normalized(match.participantId) &&
              s.fromCourseId === match.fromCourseId &&
              s.fromDate === match.fromDate &&
              s.toCourseId === match.toCourseId &&
              s.toDate === match.toDate
            ),
        );
      }

      nextWaitlist = removeUserCaseInsensitive(nextWaitlist, candidate);
      expiredCount += 1;
      console.log("expire waitlist entry: personal buffer", {
        candidate,
        effectiveBuffer,
        date: override.date,
        time: overrideCourse.time,
        hadPendingSwap: Boolean(match),
        now: now.toISOString(),
      });
    }

    if (nextWaitlist.length !== waitlist.length) {
      await updateOverrideHelper(tenantId, override.courseId, override.date, {
        waitlist: nextWaitlist,
      });
      override.waitlist = nextWaitlist;
    }
  }

  return { expiredCount, pendingSwaps };
}

// Hilfsfunktion: Override aktualisieren (tenant-scoped)
async function updateOverrideHelper(
  tenantId: string,
  courseId: number,
  date: string,
  updates: {
    participants?: string[];
    cancelledParticipants?: string[];
    swapped?: string[];
    waitlist?: string[];
  }
): Promise<void> {
  const updateExpressionParts: string[] = [];
  const expressionAttributeNames: Record<string, string> = {};
  const expressionAttributeValues: Record<string, any> = {};

  if (updates.participants !== undefined) {
    updateExpressionParts.push("#participants = :participants");
    expressionAttributeNames["#participants"] = "participants";
    expressionAttributeValues[":participants"] = { L: updates.participants.map((p) => ({ S: p })) };
  }
  if (updates.cancelledParticipants !== undefined) {
    updateExpressionParts.push("#cancelledParticipants = :cancelledParticipants");
    expressionAttributeNames["#cancelledParticipants"] = "cancelledParticipants";
    expressionAttributeValues[":cancelledParticipants"] = {
      L: updates.cancelledParticipants.map((p) => ({ S: p })),
    };
  }
  if (updates.swapped !== undefined) {
    updateExpressionParts.push("#swapped = :swapped");
    expressionAttributeNames["#swapped"] = "swapped";
    expressionAttributeValues[":swapped"] = { L: updates.swapped.map((s) => ({ S: s })) };
  }
  if (updates.waitlist !== undefined) {
    updateExpressionParts.push("#waitlist = :waitlist");
    expressionAttributeNames["#waitlist"] = "waitlist";
    expressionAttributeValues[":waitlist"] = { L: updates.waitlist.map((w) => ({ S: w })) };
  }

  if (updateExpressionParts.length === 0) {
    console.warn('No updates provided for override:', { courseId, date });
    return;
  }

  const courseId_date = `${courseId}_${date}`;
  const command = new UpdateItemCommand({
    TableName: process.env.OVERRIDES_TABLE,
    Key: {
      tenantId: { S: tenantId },
      courseId_date: { S: courseId_date },
    },
    UpdateExpression: `SET ${updateExpressionParts.join(", ")}`,
    ExpressionAttributeNames: expressionAttributeNames,
    ExpressionAttributeValues: expressionAttributeValues,
    ReturnValues: "ALL_NEW", // Für Debugging
  });

  try {
    const result = await client.send(command);
    console.log('updateOverrideHelper success:', {
      courseId,
      date,
      updates: Object.keys(updates),
      updatedAttributes: result.Attributes,
    });
  } catch (err) {
    console.error('Error updating override:', err);
    throw err;
  }
}

// Hilfsfunktion: Override erstellen (tenant-scoped)
async function createOverrideHelper(tenantId: string, override: CourseDateOverride): Promise<void> {
  const courseId_date = `${override.courseId}_${override.date}`;
  const command = new PutItemCommand({
    TableName: process.env.OVERRIDES_TABLE,
    Item: {
      tenantId: { S: tenantId },
      courseId_date: { S: courseId_date },
      courseId: { S: override.courseId.toString() },
      date: { S: override.date },
      participants: { L: (override.participants || []).map((p) => ({ S: p })) },
      ...(Array.isArray(override.cancelledParticipants)
        ? {
            cancelledParticipants: {
              L: override.cancelledParticipants.map((p) => ({ S: p })),
            },
          }
        : {}),
      swapped: { L: (override.swapped || []).map((s) => ({ S: s })) },
      waitlist: { L: (override.waitlist || []).map((w) => ({ S: w })) },
      shortNoticeCancellations: {
        L: (override.shortNoticeCancellations || []).map((w) => ({ S: w })),
      },
      ...(override.anonymousTrialCount && override.anonymousTrialCount > 0
        ? { anonymousTrialCount: { N: String(override.anonymousTrialCount) } }
        : {}),
    },
  });

  try {
    console.log('createOverrideHelper command:', JSON.stringify(command.input, null, 2));
    await client.send(command);
    console.log('createOverrideHelper success:', { courseId: override.courseId, date: override.date });
  } catch (err) {
    console.error('Error creating override:', err);
    throw err;
  }
}

export type WaitlistPromotionsResult = {
  iterations: number;
  promoted: number;
  swaps: Swap[];
  overrides: CourseDateOverride[];
};

/** Shared promotion pass — also used after staff waitlist promote (#459). */
export async function runWaitlistPromotionsForTenant(input: {
  tenantId: string;
  currentUser?: string | null;
}): Promise<WaitlistPromotionsResult> {
  const { tenantId, currentUser = null } = input;
  console.log("runWaitlistPromotionsForTenant", { tenantId, currentUser });

  let noAutomationMinutes = DEFAULT_NO_AUTOMATION_MINUTES;
  const tenantsTable = process.env.TENANTS_TABLE;
  if (tenantsTable) {
    const tenantSettings = await loadTenantSettings(client, tenantsTable, tenantId);
    noAutomationMinutes = resolveCancellationSwapCutoffMinutes(tenantSettings);
  }

  let iterations = 0;
  let changed = true;
  const maxIterations = 10;
  let promotedSwaps: Swap[] = [];
  let returnReinstated = 0;

  while (changed && iterations < maxIterations) {
    changed = false;
    iterations++;

    // 1) Alle pending Swaps des Tenants laden
    const pendingSwapsCommand = new QueryCommand({
      TableName: process.env.SWAPS_TABLE,
      KeyConditionExpression: "tenantId = :tid",
      FilterExpression: "#s = :s",
      ExpressionAttributeNames: { "#s": "status" },
      ExpressionAttributeValues: { ":tid": { S: tenantId }, ":s": { S: "pending" } },
      ConsistentRead: true,
    });
    const pendingSwapsData = await client.send(pendingSwapsCommand);
    const pendingSwaps: Swap[] = (pendingSwapsData.Items || [])
      .map((item) => dynamoItemToSwap(item))
      .filter((swap): swap is Swap => swap != null);
    console.log('pendingSwaps:', pendingSwaps);

    // 2) Alle Courses des Tenants laden
    const coursesCommand = new QueryCommand({
      TableName: process.env.COURSES_TABLE,
      KeyConditionExpression: "tenantId = :tid",
      ExpressionAttributeValues: { ":tid": { S: tenantId } },
      ConsistentRead: true,
    });
    const coursesData = await client.send(coursesCommand);
    const courses: Course[] = (coursesData.Items || []).map((item) => ({
      id: Number(item.id?.N ?? item.courseId?.S ?? 0),
      name: item.name.S!,
      weekday: item.weekday.S!,
      time: item.time.S!,
      capacity: Number(item.capacity.N!),
      overbookLimit: item.overbookLimit?.N ? Number(item.overbookLimit.N) : 0,
      participants: item.participants.L ? item.participants.L.map((p: any) => p.S) : [],
      dates: item.dates.L ? item.dates.L.map((d: any) => d.S) : [],
    }));
    console.log('courses:', courses);

    const enrollmentsTable = process.env.COURSE_ENROLLMENTS_TABLE;
    const allEnrollments = enrollmentsTable
      ? await queryCourseEnrollments({
          client,
          tableName: enrollmentsTable,
          tenantId,
        })
      : [];

    // 3) Alle Overrides des Tenants laden
    const overridesCommand = new QueryCommand({
      TableName: process.env.OVERRIDES_TABLE,
      KeyConditionExpression: "tenantId = :tid",
      ExpressionAttributeValues: { ":tid": { S: tenantId } },
      ConsistentRead: true,
    });
    const overridesData = await client.send(overridesCommand);
    const allOverrides: CourseDateOverride[] = (overridesData.Items || []).map((item) =>
      mapOverrideItem(item),
    );

    // Filtere Overrides: zukünftige Termine oder heutige Termine mit Puffer
    const now = new Date();

    // #438: Wartelisten-Einträge außerhalb des Nachrückfensters bereinigen (vor Promotion).
    const expired = await expireWaitlistEntriesPastBuffer({
      tenantId,
      overrides: allOverrides,
      courses,
      pendingSwaps,
      now,
      studioCutoffMinutes: noAutomationMinutes,
    });
    pendingSwaps.length = 0;
    pendingSwaps.push(...expired.pendingSwaps);
    if (expired.expiredCount > 0) {
      changed = true;
      console.log("waitlist buffer expirations applied", {
        expiredCount: expired.expiredCount,
      });
    }

    const futureOverrides = allOverrides.filter((o) => {
      const course = courses.find((c) => c.id === o.courseId);
      if (!course) return false;
      return isCourseInFuture(o.date, course.time, now, noAutomationMinutes);
    });
    console.log('futureOverrides:', futureOverrides);

    // 4) Durchsuche Overrides nach freien Plätzen mit Warteliste
    const personalBufferCache = new Map<string, number>();
    for (const override of futureOverrides) {
      console.log('override:', override);
      const overrideCourse = courses.find((c) => c.id === override.courseId);
      if (!overrideCourse) continue;

      const participantCount = resolveEffectiveTermOccupancy(
        overrideCourse,
        override,
        allEnrollments,
        override.date,
      ).participants.length;
      const guestCount = override.anonymousTrialCount ?? 0;
      console.log('waitlist promotion check:', {
        participantCount,
        guestCount,
        capacity: overrideCourse.capacity,
        overbookLimit: overrideCourse.overbookLimit ?? 0,
      });
      // #453: Rückkehr-Anfrage vor normalen Tauschanfragen.
      // Vor dem Studio-Cutoff bis maxCapacity, auch in der Überbelegung und auch im
      // persönlichen Zeitpuffer. Im Studio-Cutoff kein Automatismus (futureOverrides).
      const returnCandidate = (override.waitlist ?? []).find((candidate) =>
        isCancellationReturnRequest(candidate, override.cancelledParticipants, override.waitlist),
      );
      if (returnCandidate && hasBookingCapacity(participantCount, overrideCourse, guestCount)) {
          const swapsTable = process.env.SWAPS_TABLE;
          const blockedByActiveOriginSwap =
            swapsTable != null &&
            (await userHasActiveSwapFromOrigin({
              client,
              swapsTable,
              tenantId,
              user: returnCandidate,
              courseId: override.courseId,
              date: override.date,
            }));
          if (!blockedByActiveOriginSwap) {
            const stemParticipants = resolveStemForDate(
              overrideCourse,
              allEnrollments,
              override.date,
            );
            const onStem =
              listIncludesAnyUserRef(stemParticipants, [returnCandidate]) ||
              listIncludesAnyUserRef(overrideCourse.participants, [returnCandidate]);
            const nextLists = listsAfterReturnReinstatement({
              user: returnCandidate,
              cancelledParticipants: override.cancelledParticipants,
              waitlist: override.waitlist,
              swapped: override.swapped,
              onStem,
            });
            await updateOverrideHelper(tenantId, override.courseId, override.date, {
              participants: [],
              cancelledParticipants: nextLists.cancelledParticipants,
              swapped: nextLists.swapped,
              waitlist: nextLists.waitlist,
            });
            override.cancelledParticipants = nextLists.cancelledParticipants;
            override.swapped = nextLists.swapped;
            override.waitlist = nextLists.waitlist;

            const originSwaps = pendingSwaps.filter(
              (s) =>
                normalized(s.participantId) === normalized(returnCandidate) &&
                s.fromCourseId === override.courseId &&
                s.fromDate === override.date,
            );
            for (const originSwap of originSwaps) {
              await deletePendingSwap(tenantId, originSwap);
              const target = allOverrides.find(
                (o) => o.courseId === originSwap.toCourseId && o.date === originSwap.toDate,
              );
              if (!target) continue;
              const newTargetWaitlist = removeUserCaseInsensitive(target.waitlist, returnCandidate);
              await updateOverrideHelper(tenantId, originSwap.toCourseId, originSwap.toDate, {
                waitlist: newTargetWaitlist,
              });
              target.waitlist = newTargetWaitlist;
            }

            try {
              await notifyParticipantAbsenceWithdrawn(client, {
                tenantId,
                userId: returnCandidate,
                courseName: overrideCourse.name,
                dateIso: override.date,
                time: overrideCourse.time,
                participantsTable: process.env.PARTICIPANTS_TABLE,
                sesSourceEmail: process.env.SES_SOURCE_EMAIL,
                baseUrl: resolveAppBaseUrlForTenant(tenantId) || undefined,
              });
            } catch (notificationError) {
              console.warn("processPromotions return reinstatement mail failed", {
                tenantId,
                user: returnCandidate,
                error: notificationError,
              });
            }

            changed = true;
            returnReinstated += 1;
            continue;
          }
      }

      if (!canPromoteFromWaitlist(participantCount, overrideCourse, guestCount)) continue;

      // Wähle promotedUser: currentUser priorisieren, sonst ersten Waitlist-Eintrag
      // mit passendem pending Swap (stale Waitlist-Einträge überspringen).
      const waitlistCandidates = override.waitlist ?? [];
      const prioritizedCandidates =
        currentUser && includesUserCaseInsensitive(waitlistCandidates, currentUser)
          ? [
              currentUser,
              ...waitlistCandidates.filter(
                (entry) => normalized(entry) !== normalized(currentUser),
              ),
            ]
          : waitlistCandidates;

      let correspondingSwap: Swap | undefined;
      for (const candidate of prioritizedCandidates) {
        const match = pendingSwaps.find(
          (s) =>
            normalized(s.participantId) === normalized(candidate) &&
            s.toCourseId === override.courseId &&
            s.toDate === override.date,
        );
        if (!match) continue;

        // Persönlicher Puffer (#438): Default = Studio-Absagefrist, nur länger möglich.
        // Studio-Cutoff filtert bereits futureOverrides; hier zusätzliche individuelle Sperre.
        const effectiveBuffer = await resolveEffectiveWaitlistBufferMinutes(
          tenantId,
          candidate,
          noAutomationMinutes,
          personalBufferCache,
        );
        if (!isCourseInFuture(override.date, overrideCourse.time, now, effectiveBuffer)) {
          // Safety net — expire-Pass sollte das schon erledigt haben.
          console.log("skip waitlist promotion: personal buffer", {
            candidate,
            effectiveBuffer,
            date: override.date,
            time: overrideCourse.time,
            now: now.toISOString(),
          });
          continue;
        }

        correspondingSwap = match;
        break;
      }
      console.log(
        'promotion candidate resolution:',
        {
          overrideCourseId: override.courseId,
          overrideDate: override.date,
          waitlistCandidates: prioritizedCandidates,
          correspondingSwap,
        },
      );
      if (!correspondingSwap) continue;

      const promotedSwapUser = correspondingSwap.participantId!;
      const participantsTable = process.env.PARTICIPANTS_TABLE;
      const promotedAliases = participantsTable
        ? await resolveParticipantRefAliases(
            client,
            participantsTable,
            tenantId,
            promotedSwapUser,
          )
        : [promotedSwapUser];
      changed = true;
      promotedSwaps.push(correspondingSwap);

      // 5) Swap auf 'active' setzen
      const swapId = `${correspondingSwap.fromDate}_${correspondingSwap.fromCourseId}_${correspondingSwap.toDate}_${correspondingSwap.toCourseId}`;
      const user_swapId = `${promotedSwapUser}#${swapId}`;
      const updateSwapCommand = new UpdateItemCommand({
        TableName: process.env.SWAPS_TABLE,
        Key: {
          tenantId: { S: tenantId },
          user_swapId: { S: user_swapId },
        },
        UpdateExpression: "SET #status = :status, fromDate_fromCourseId_status = :fromStatus, toDate_toCourseId_status = :toStatus",
        ExpressionAttributeNames: {
          "#status": "status",
        },
        ExpressionAttributeValues: {
          ":status": { S: "active" },
          ":fromStatus": { S: `${correspondingSwap.fromDate}_${correspondingSwap.fromCourseId}_active` },
          ":toStatus": { S: `${correspondingSwap.toDate}_${correspondingSwap.toCourseId}_active` },
        },
      });
      await client.send(updateSwapCommand);
      console.log(`[processPromotions] Swap updated to active: ${swapId}`);

      // 6) Ziel-Override aktualisieren (Delta: nur swapped + Waitlist)
      const targetResolved = resolveEffectiveTermOccupancy(overrideCourse, override, allEnrollments, override.date);
      const newSwapped = addUserUniqueCaseInsensitive(
        Array.isArray(override.cancelledParticipants)
          ? (override.swapped ?? [])
          : targetResolved.swapped,
        promotedSwapUser,
      );
      const newWaitlist = removeUserCaseInsensitive(override.waitlist, promotedSwapUser);
      const newCancelled = Array.isArray(override.cancelledParticipants)
        ? (override.cancelledParticipants ?? [])
        : targetResolved.cancelledParticipants;
      console.log('Updating target override:', {
        courseId: override.courseId,
        date: override.date,
        newSwapped,
        newWaitlist,
        newCancelled,
      });
      await updateOverrideHelper(tenantId, override.courseId, override.date, {
        participants: [],
        cancelledParticipants: newCancelled,
        swapped: newSwapped,
        waitlist: newWaitlist,
      });

      // 7) Ursprung-Override bereinigen (Delta: RC am Stamm)
      const originOverride = allOverrides.find(
        (o) => o.courseId === correspondingSwap.fromCourseId && o.date === correspondingSwap.fromDate
      );
      const originCourse = courses.find((c) => c.id === correspondingSwap.fromCourseId);
      if (originOverride) {
        const originResolved = originCourse
          ? resolveEffectiveTermOccupancy(originCourse, originOverride, allEnrollments, originOverride.date)
          : {
              cancelledParticipants: originOverride.cancelledParticipants ?? [],
              swapped: originOverride.swapped ?? [],
            };
        const stemParticipants = originCourse
          ? resolveStemForDate(originCourse, allEnrollments, correspondingSwap.fromDate)
          : [];
        const onStem =
          !!originCourse &&
          (listIncludesAnyUserRef(stemParticipants, promotedAliases) ||
            listIncludesAnyUserRef(originCourse.participants, promotedAliases));
        const newOriginCancelled = onStem
          ? withRegularCancellation(
              Array.isArray(originOverride.cancelledParticipants)
                ? originOverride.cancelledParticipants
                : originResolved.cancelledParticipants,
              promotedSwapUser,
            )
          : Array.isArray(originOverride.cancelledParticipants)
            ? (originOverride.cancelledParticipants ?? [])
            : originResolved.cancelledParticipants;
        const newOriginSwapped = removeUserCaseInsensitive(
          Array.isArray(originOverride.cancelledParticipants)
            ? (originOverride.swapped ?? [])
            : originResolved.swapped,
          promotedSwapUser,
        );
        const newOriginWaitlist = removeUserCaseInsensitive(originOverride.waitlist, promotedSwapUser);
        console.log('Updating origin override:', {
          courseId: correspondingSwap.fromCourseId,
          date: correspondingSwap.fromDate,
          newOriginCancelled,
          newOriginSwapped,
          newOriginWaitlist,
        });
        await updateOverrideHelper(tenantId, correspondingSwap.fromCourseId, correspondingSwap.fromDate, {
          participants: [],
          cancelledParticipants: newOriginCancelled,
          swapped: newOriginSwapped,
          waitlist: newOriginWaitlist,
        });
      } else if (
        originCourse &&
        (listIncludesAnyUserRef(
          resolveStemForDate(originCourse, allEnrollments, correspondingSwap.fromDate),
          promotedAliases,
        ) ||
          listIncludesAnyUserRef(originCourse.participants, promotedAliases))
      ) {
        const newOriginOverride: CourseDateOverride = {
          courseId: correspondingSwap.fromCourseId,
          date: correspondingSwap.fromDate,
          participants: [],
          cancelledParticipants: [promotedSwapUser],
          swapped: [],
          waitlist: [],
        };
        console.log('Creating origin override:', newOriginOverride);
        await createOverrideHelper(tenantId, newOriginOverride);
      }

      // 8) Andere pending Swaps des Users stornieren
      const pendingOriginSwaps = pendingSwaps.filter(
        (s) =>
          normalized(s.participantId) === normalized(promotedSwapUser) &&
          s.fromCourseId === correspondingSwap.fromCourseId &&
          s.fromDate === correspondingSwap.fromDate &&
          (s.toCourseId !== correspondingSwap.toCourseId || s.toDate !== correspondingSwap.toDate)
      );
      for (const originSwap of pendingOriginSwaps) {
        const originSwapId = `${originSwap.fromDate}_${originSwap.fromCourseId}_${originSwap.toDate}_${originSwap.toCourseId}`;
        const originUser_swapId = `${originSwap.participantId}#${originSwapId}`;
        const deleteCommand = new DeleteItemCommand({
          TableName: process.env.SWAPS_TABLE,
          Key: {
            tenantId: { S: tenantId },
            user_swapId: { S: originUser_swapId },
          },
        });
        console.log('Deleting swap:', { originSwapId, participantId: originSwap.participantId });
        await client.send(deleteCommand);

        const targetOriginOverride = allOverrides.find(
          (o) => o.courseId === originSwap.toCourseId && o.date === originSwap.toDate
        );
        if (targetOriginOverride) {
          const newTargetWaitlist = removeUserCaseInsensitive(targetOriginOverride.waitlist, promotedSwapUser);
          console.log('Updating target waitlist for cancelled swap:', {
            courseId: originSwap.toCourseId,
            date: originSwap.toDate,
            newTargetWaitlist,
          });
          await updateOverrideHelper(tenantId, originSwap.toCourseId, originSwap.toDate, {
            waitlist: newTargetWaitlist,
          });
        }

        console.log(
          `[processPromotions] Storniert pending Swap: ${originSwap.participantId} von ${originSwap.fromCourseId}/${originSwap.fromDate} → ${originSwap.toCourseId}/${originSwap.toDate}`
        );
      }

      console.log(
        `[processPromotions] ${promotedSwapUser} nachgerückt von ${correspondingSwap.fromCourseId}/${correspondingSwap.fromDate} → ${override.courseId}/${override.date}`
      );

      try {
        const loginUrl = resolveAppBaseUrlForTenant(tenantId) || undefined;
        const mailSummary = await notifyWaitlistPromotion(client, {
          tenantId,
          swap: {
            participantId: promotedSwapUser,
            toCourseId: correspondingSwap.toCourseId,
            toDate: correspondingSwap.toDate,
          },
          coursesTable: process.env.COURSES_TABLE,
          participantsTable: process.env.PARTICIPANTS_TABLE,
          sesSourceEmail: process.env.SES_SOURCE_EMAIL,
          loginUrl,
        });
        console.info("processPromotions waitlist mail summary", {
          tenantId,
          user: promotedSwapUser,
          ...mailSummary,
        });
      } catch (notificationError) {
        console.warn("processPromotions waitlist notification failed", {
          tenantId,
          user: promotedSwapUser,
          error: notificationError,
        });
      }
    }

    if (iterations >= maxIterations) {
      console.warn('[processPromotions] Max iterations reached - potential loop detected');
    }
  }

  // 9) Aktualisierte Swaps und Overrides des Tenants laden
  const updatedSwapsCommand = new QueryCommand({
    TableName: process.env.SWAPS_TABLE,
    KeyConditionExpression: "tenantId = :tid",
    ExpressionAttributeValues: { ":tid": { S: tenantId } },
    ConsistentRead: true,
  });
  const updatedSwapsData = await client.send(updatedSwapsCommand);
  const updatedSwaps: Swap[] = (updatedSwapsData.Items || [])
    .map((item) => dynamoItemToSwap(item))
    .filter((swap): swap is Swap => swap != null);

  const updatedOverridesCommand = new QueryCommand({
    TableName: process.env.OVERRIDES_TABLE,
    KeyConditionExpression: "tenantId = :tid",
    ExpressionAttributeValues: { ":tid": { S: tenantId } },
    ConsistentRead: true,
  });
  const updatedOverridesData = await client.send(updatedOverridesCommand);
  const updatedOverrides: CourseDateOverride[] = (updatedOverridesData.Items || []).map((item) =>
    mapOverrideItem(item),
  );
  console.log(`[processPromotions] Complete after ${iterations} iterations`);
    

  return {
    iterations,
    promoted: promotedSwaps.length + returnReinstated,
    swaps: updatedSwaps,
    overrides: updatedOverrides,
  };
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  try {
    const { tenantId, userId } = getTenantContext(event);
    console.log("processPromotions tenant context", { tenantId, userId });

    if (!event.body) {
      return { statusCode: 400, body: JSON.stringify({ error: "Missing request body" }) };
    }
    const body = JSON.parse(event.body);
    const currentUser =
      event.requestContext?.authorizer?.principalId || body.currentUser || null;

    const result = await runWaitlistPromotionsForTenant({ tenantId, currentUser });
    return {
      statusCode: 200,
      body: JSON.stringify({
        message: "Promotions processed",
        ...result,
      }),
    };
  } catch (error) {
    console.error("Error in processPromotions:", error);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Failed to process promotions" }),
    };
  }
};
