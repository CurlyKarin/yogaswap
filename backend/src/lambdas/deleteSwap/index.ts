import { APIGatewayProxyEvent, APIGatewayProxyResult } from "aws-lambda";
import { DeleteItemCommand, GetItemCommand } from "@aws-sdk/client-dynamodb";
import { canCancelSwap, type SwapStatus } from "@yogaswap/shared";
import { getTenantContext } from "../shared/tenantContext";
import { dynamoClient } from "../shared/dynamoClient";
import { getDelegationErrorResponse } from "../shared/delegation";
import { getDelegationSubjectPolicyErrorResponse } from "../shared/delegationSubjectPolicy";
import { findSwapByUserRef } from "../shared/swapQueryHelpers";

const client = dynamoClient;

async function loadCourseTime(
  tenantId: string,
  coursesTable: string,
  courseId: string,
): Promise<string | null> {
  const response = await client.send(
    new GetItemCommand({
      TableName: coursesTable,
      Key: { tenantId: { S: tenantId }, courseId: { S: courseId } },
      ConsistentRead: true,
    }),
  );
  if (!response.Item) return null;
  return response.Item.time?.S ?? "";
}

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const { tenantId, userId, actingForUserId } = getTenantContext(event);
  const swapId = event.pathParameters?.swapId;
  const user = event.queryStringParameters?.user;
  console.log("DeleteSwap params:", { swapId, user });
  console.log("deleteSwap tenant context:", { tenantId, userId, actingForUserId });

  const delegationErrorResponse = getDelegationErrorResponse({
    action: "delete_swap",
    actorUserId: userId,
    actingForUserId,
  });
  if (delegationErrorResponse) {
    console.warn("deleteSwap blocked by delegation policy", {
      statusCode: delegationErrorResponse.statusCode,
      body: delegationErrorResponse.body,
    });
    return delegationErrorResponse;
  }
  const subjectPolicyError = await getDelegationSubjectPolicyErrorResponse({
    client,
    tenantsTable: process.env.TENANTS_TABLE,
    participantsTable: process.env.PARTICIPANTS_TABLE,
    tenantId,
    actingForUserId,
  });
  if (subjectPolicyError) {
    console.warn("deleteSwap blocked by subject policy", {
      statusCode: subjectPolicyError.statusCode,
      body: subjectPolicyError.body,
    });
    return subjectPolicyError;
  }

  const swapsTable = process.env.SWAPS_TABLE;
  const coursesTable = process.env.COURSES_TABLE;

  if (!swapId || !user) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: "Missing swapId or user parameter" }),
    };
  }
  if (!swapsTable) {
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "SWAPS_TABLE env var is not set" }),
    };
  }

  console.log("deleteSwap audit", {
    tenantId,
    actorUserId: userId ?? null,
    actingForUserId: actingForUserId ?? null,
    swapId,
    user,
  });

  try {
    const found = await findSwapByUserRef({
      client,
      swapsTable,
      tenantId,
      swapId,
      userRef: user,
      participantsTable: process.env.PARTICIPANTS_TABLE,
    });
    if (!found) {
      return {
        statusCode: 404,
        body: JSON.stringify({ error: "Swap not found" }),
      };
    }
    const { user_swapId, item: swapItem } = found;

    const fromDate = swapItem.fromDate?.S;
    const toDate = swapItem.toDate?.S;
    const fromCourseId = swapItem.fromCourseId?.S;
    const toCourseId = swapItem.toCourseId?.S;

    if (fromDate && toDate && fromCourseId && toCourseId && coursesTable) {
      const [fromTime, toTime] = await Promise.all([
        loadCourseTime(tenantId, coursesTable, fromCourseId),
        loadCourseTime(tenantId, coursesTable, toCourseId),
      ]);

      if (fromTime != null && toTime != null) {
        const status: SwapStatus = swapItem.status?.S === "pending" ? "pending" : "active";
        const swap = {
          fromCourseId: Number.parseInt(fromCourseId, 10),
          fromDate,
          toCourseId: Number.parseInt(toCourseId, 10),
          toDate,
          status,
        };
        const courses = [
          { id: swap.fromCourseId, time: fromTime },
          { id: swap.toCourseId, time: toTime },
        ];
        if (!canCancelSwap(swap, courses)) {
          const error =
            status === "active"
              ? "Dieser Tausch kann nicht mehr abgebrochen werden — der Zieltermin liegt in der Vergangenheit."
              : "Dieser Tausch kann nicht mehr abgebrochen werden — Ursprung und Zieltermin liegen in der Vergangenheit.";
          return {
            statusCode: 403,
            body: JSON.stringify({ error }),
          };
        }
      }
    }

    const command = new DeleteItemCommand({
      TableName: swapsTable,
      Key: {
        tenantId: { S: tenantId },
        user_swapId: { S: user_swapId },
      },
    });

    console.log("DeleteSwap command:", command.input);
    await client.send(command);
    console.log("DeleteSwap success:", { swapId, user });
    return {
      statusCode: 200,
      body: JSON.stringify({ message: "Swap deleted successfully" }),
    };
  } catch (err) {
    console.error("Error deleting swap:", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Internal Server Error" }),
    };
  }
};
