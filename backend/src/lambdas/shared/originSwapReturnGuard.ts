import { QueryCommand, type DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { Swap } from "@yogaswap/shared";
import { includesUserCaseInsensitive } from "@yogaswap/shared";
import { dynamoItemToSwap } from "./swapDynamo";

export const ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN =
  "Absage kann nicht zurückgenommen werden, solange ein erfüllter Tausch von diesem Termin besteht.";

export const ACTIVE_ORIGIN_SWAP_BLOCKS_RETURN_REQUEST =
  "Anfrage auf Rücknahme ist nicht möglich, solange ein erfüllter Tausch von diesem Termin besteht.";

export function nicknamesNewlyOnCancellationReturnRequest(params: {
  beforeCancelled?: string[];
  beforeWaitlist?: string[];
  afterCancelled?: string[];
  afterWaitlist?: string[];
}): string[] {
  const afterCancelled = params.afterCancelled ?? [];
  const beforeWaitlist = params.beforeWaitlist ?? [];
  return (params.afterWaitlist ?? []).filter(
    (name) =>
      includesUserCaseInsensitive(afterCancelled, name) &&
      !includesUserCaseInsensitive(beforeWaitlist, name),
  );
}

export function nicknamesLeavingRegularCancellation(
  beforeCancelled: string[] | undefined,
  afterCancelled: string[] | undefined,
): string[] {
  const before = beforeCancelled ?? [];
  const after = afterCancelled ?? [];
  return before.filter((name) => !includesUserCaseInsensitive(after, name));
}

export function hasActiveSwapFromOrigin(
  swaps: Array<Pick<Swap, "participantId" | "fromCourseId" | "fromDate" | "status">>,
  user: string,
  courseId: number,
  date: string,
): boolean {
  const needle = user.toLowerCase();
  return swaps.some(
    (swap) =>
      swap.status === "active" &&
      swap.fromCourseId === courseId &&
      swap.fromDate === date &&
      (swap.participantId ?? "").toLowerCase() === needle,
  );
}

export async function userHasActiveSwapFromOrigin(params: {
  client: DynamoDBClient;
  swapsTable: string;
  tenantId: string;
  user: string;
  courseId: number;
  date: string;
}): Promise<boolean> {
  const response = await params.client.send(
    new QueryCommand({
      TableName: params.swapsTable,
      KeyConditionExpression: "tenantId = :tid AND begins_with(#sk, :prefix)",
      ExpressionAttributeNames: { "#sk": "user_swapId" },
      ExpressionAttributeValues: {
        ":tid": { S: params.tenantId },
        ":prefix": { S: `${params.user}#` },
      },
      ConsistentRead: true,
    }),
  );
  const swaps = (response.Items ?? [])
    .map((item) => dynamoItemToSwap(item))
    .filter((swap): swap is Swap => swap != null);
  return hasActiveSwapFromOrigin(swaps, params.user, params.courseId, params.date);
}
