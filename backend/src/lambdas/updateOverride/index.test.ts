import { mockClient } from 'aws-sdk-client-mock';
import {
  DynamoDBClient,
  GetItemCommand,
  QueryCommand,
  UpdateItemCommand,
  UpdateItemCommandInput,
} from '@aws-sdk/client-dynamodb';
import { handler } from './index';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const dynamoMock = mockClient(DynamoDBClient);

function mockCourseAndOverrideLookup() {
  dynamoMock
    .on(GetItemCommand)
    .resolvesOnce({
      Item: {
        tenantId: { S: 'default-tenant' },
        courseId: { S: '1' },
        time: { S: '10:00' },
        capacity: { N: '12' },
        overbookLimit: { N: '0' },
        participants: { L: [{ S: 'Luna' }] },
      },
    })
    .resolvesOnce({ Item: undefined });
}

beforeEach(() => {
  dynamoMock.reset();
  process.env.OVERRIDES_TABLE = 'yogaswap-backend-demo-courseOverrides-table';
  process.env.COURSES_TABLE = 'test-courses-table';
  delete process.env.TENANTS_TABLE;
  delete process.env.MEMBERSHIPS_TABLE;
});

describe('updateOverride Lambda', () => {
  it('should update an override successfully', async () => {
    mockCourseAndOverrideLookup();
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        participants: ['Luna', 'Kai'],
        swapped: ['Luna'],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ message: 'Override updated' });
    expect(dynamoMock.commandCalls(GetItemCommand)).toHaveLength(2);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(0);

    // Zugriff auf das Input-Objekt des Commands (typisiert!)
    const call = dynamoMock.commandCalls(UpdateItemCommand)[0].args[0].input as UpdateItemCommandInput;

    expect(call.TableName).toBe('yogaswap-backend-demo-courseOverrides-table');
    expect(call.Key).toEqual({
      tenantId: { S: 'default-tenant' },
      courseId_date: { S: '1_2025-10-01' },
    });
    expect(call.UpdateExpression).toBe(
      'SET #participants = :participants, #swapped = :swapped, #actorUserId = :actorUserId, #actingForUserId = :actingForUserId',
    );
    expect(call.ExpressionAttributeNames).toEqual({
      '#participants': 'participants',
      '#swapped': 'swapped',
      '#actorUserId': 'actorUserId',
      '#actingForUserId': 'actingForUserId',
    });
    expect(call.ExpressionAttributeValues).toEqual({
      ':participants': { L: [{ S: 'Luna' }, { S: 'Kai' }] },
      ':swapped': { L: [{ S: 'Luna' }] },
      ':actorUserId': { NULL: true },
      ':actingForUserId': { NULL: true },
    });
  });

  it('should return 400 for missing courseId or date', async () => {
    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1' },
      body: JSON.stringify({ participants: ['Luna'] }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ error: 'Missing courseId or date' });
    expect(dynamoMock.calls()).toHaveLength(0);
  });

  it('should return 400 for invalid participants array', async () => {
    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({ participants: ['Luna', 123] }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toBe('Invalid participants array');
    expect(dynamoMock.calls()).toHaveLength(0);
  });

  it('should return 400 for no fields to update', async () => {
    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({}),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body)).toEqual({ error: 'No fields to update' });
    expect(dynamoMock.calls()).toHaveLength(0);
  });

  it('should update anonymousTrialCount successfully', async () => {
    dynamoMock
      .on(GetItemCommand)
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId: { S: '1' },
          time: { S: '10:00' },
          capacity: { N: '8' },
          overbookLimit: { N: '2' },
          participants: { L: [{ S: 'Luna' }, { S: 'Kai' }] },
        },
      })
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId_date: { S: '1_2025-10-01' },
          courseId: { S: '1' },
          date: { S: '2025-10-01' },
          participants: { L: [{ S: 'Luna' }, { S: 'Kai' }] },
        },
      });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({ anonymousTrialCount: 2 }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    const call = dynamoMock.commandCalls(UpdateItemCommand)[0].args[0].input as UpdateItemCommandInput;
    expect(call.ExpressionAttributeValues?.[':anonymousTrialCount']).toEqual({ N: '2' });
  });

  it('should return 400 when guests exceed maxCapacity with default block (#455)', async () => {
    process.env.MEMBERSHIPS_TABLE = 'memberships';
    const courseItem = {
      tenantId: { S: 'default-tenant' },
      courseId: { S: '1' },
      time: { S: '10:00' },
      capacity: { N: '4' },
      overbookLimit: { N: '0' },
      participants: { L: [{ S: 'Luna' }, { S: 'Kai' }, { S: 'Mia' }, { S: 'Noa' }] },
    };
    const overrideItem = {
      tenantId: { S: 'default-tenant' },
      courseId_date: { S: '1_2025-10-01' },
      courseId: { S: '1' },
      date: { S: '2025-10-01' },
      participants: { L: [{ S: 'Luna' }, { S: 'Kai' }, { S: 'Mia' }, { S: 'Noa' }] },
    };
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === process.env.COURSES_TABLE) {
        return Promise.resolve({ Item: courseItem });
      }
      if (input.TableName === process.env.OVERRIDES_TABLE) {
        return Promise.resolve({ Item: overrideItem });
      }
      if (input.TableName === process.env.MEMBERSHIPS_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            userId: { S: 'admin' },
            role: { S: 'admin' },
          },
        });
      }
      return Promise.resolve({ Item: undefined });
    });

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({ anonymousTrialCount: 1 }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {
        authorizer: { jwt: { claims: { nickname: 'admin' } } },
      } as unknown as APIGatewayProxyEvent['requestContext'],
    };

    const result = await handler(event);

    // Guest-only Soft-Exceed (#427/#455): Default block → 400, kein Soft-Confirm.
    expect(result.statusCode).toBe(400);
    const body = JSON.parse(result.body);
    expect(body.code).toBe('capacity_exceeded_blocked');
    expect(body.error).toMatch(/Raumgrenze|Maximal 4|überschritten/i);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('rejects confirmExceedMaxCapacity for participant role on update (#456)', async () => {
    process.env.TENANTS_TABLE = 'tenants';
    process.env.MEMBERSHIPS_TABLE = 'memberships';
    const courseItem = {
      tenantId: { S: 'default-tenant' },
      courseId: { S: '1' },
      time: { S: '10:00' },
      capacity: { N: '4' },
      overbookLimit: { N: '0' },
      participants: { L: [{ S: 'Luna' }, { S: 'Kai' }, { S: 'Mia' }, { S: 'Noa' }] },
    };
    const overrideItem = {
      tenantId: { S: 'default-tenant' },
      courseId_date: { S: '1_2025-10-01' },
      courseId: { S: '1' },
      date: { S: '2025-10-01' },
      participants: { L: [{ S: 'Luna' }, { S: 'Kai' }, { S: 'Mia' }, { S: 'Noa' }] },
    };
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === process.env.COURSES_TABLE) {
        return Promise.resolve({ Item: courseItem });
      }
      if (input.TableName === process.env.OVERRIDES_TABLE) {
        return Promise.resolve({ Item: overrideItem });
      }
      if (input.TableName === process.env.TENANTS_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            settings: { M: { staffOverCapacityMode: { S: 'warn' } } },
          },
        });
      }
      if (input.TableName === process.env.MEMBERSHIPS_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            userId: { S: 'alice' },
            role: { S: 'participant' },
          },
        });
      }
      return Promise.resolve({ Item: undefined });
    });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        anonymousTrialCount: 1,
        confirmExceedMaxCapacity: true,
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {
        authorizer: { jwt: { claims: { nickname: 'alice' } } },
      } as unknown as APIGatewayProxyEvent['requestContext'],
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(403);
    expect(JSON.parse(result.body).error).toMatch(/Forbidden/i);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('allows removing swapped-in while still over maxCapacity (#458)', async () => {
    dynamoMock
      .on(GetItemCommand)
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId: { S: '1' },
          time: { S: '10:00' },
          capacity: { N: '7' },
          overbookLimit: { N: '0' },
          participants: {
            L: [
              { S: 'a' },
              { S: 'b' },
              { S: 'c' },
              { S: 'd' },
              { S: 'e' },
              { S: 'f' },
            ],
          },
        },
      })
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId_date: { S: '1_2025-10-01' },
          courseId: { S: '1' },
          date: { S: '2025-10-01' },
          participants: { L: [] },
          cancelledParticipants: { L: [] },
          // Soft-Exceed: 6 Stamm + 2 Swap-ins = 8 > max 7
          swapped: { L: [{ S: 'xavier' }, { S: 'yara' }] },
        },
      });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        participants: [],
        swapped: ['yara'],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
  });

  it('allows SN flag while still over maxCapacity (#458)', async () => {
    dynamoMock
      .on(GetItemCommand)
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId: { S: '1' },
          time: { S: '10:00' },
          capacity: { N: '7' },
          overbookLimit: { N: '0' },
          participants: {
            L: [
              { S: 'a' },
              { S: 'b' },
              { S: 'c' },
              { S: 'd' },
              { S: 'e' },
              { S: 'f' },
              { S: 'g' },
            ],
          },
        },
      })
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId_date: { S: '1_2025-10-01' },
          courseId: { S: '1' },
          date: { S: '2025-10-01' },
          participants: { L: [] },
          cancelledParticipants: { L: [] },
          swapped: { L: [{ S: 'xavier' }] },
        },
      });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });
    dynamoMock.on(UpdateItemCommand).resolves({});

    // Belegung bleibt 8 > 7; nur SN-Flag + swapped unverändert (wie cancelSwap Cutoff)
    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        participants: [],
        swapped: ['xavier'],
        shortNoticeCancellations: ['xavier'],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
  });

  it('still blocks roster increase while over maxCapacity', async () => {
    dynamoMock
      .on(GetItemCommand)
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId: { S: '1' },
          time: { S: '10:00' },
          capacity: { N: '7' },
          overbookLimit: { N: '0' },
          participants: {
            L: [
              { S: 'a' },
              { S: 'b' },
              { S: 'c' },
              { S: 'd' },
              { S: 'e' },
              { S: 'f' },
              { S: 'g' },
            ],
          },
        },
      })
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId_date: { S: '1_2025-10-01' },
          courseId: { S: '1' },
          date: { S: '2025-10-01' },
          participants: { L: [] },
          cancelledParticipants: { L: [] },
          swapped: { L: [{ S: 'xavier' }] },
        },
      });
    dynamoMock.on(QueryCommand).resolves({ Items: [] });

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        participants: [],
        swapped: ['xavier', 'yara'],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatch(/Maximal 7 Plätze/i);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('allows reducing guests while still over maxCapacity (#427)', async () => {
    dynamoMock
      .on(GetItemCommand)
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId: { S: '1' },
          time: { S: '10:00' },
          capacity: { N: '4' },
          overbookLimit: { N: '0' },
          participants: { L: [{ S: 'Luna' }, { S: 'Kai' }, { S: 'Mia' }, { S: 'Noa' }] },
        },
      })
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId_date: { S: '1_2025-10-01' },
          courseId: { S: '1' },
          date: { S: '2025-10-01' },
          participants: { L: [{ S: 'Luna' }, { S: 'Kai' }, { S: 'Mia' }, { S: 'Noa' }] },
          anonymousTrialCount: { N: '2' },
        },
      });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({ anonymousTrialCount: 1 }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(200);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
  });

  it('should handle DynamoDB errors gracefully', async () => {
    mockCourseAndOverrideLookup();
    dynamoMock.on(UpdateItemCommand).rejects(new Error('DynamoDB failure'));

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({ participants: ['Luna'] }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(500);
    expect(JSON.parse(result.body)).toEqual({ error: 'Failed to update override' });
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
  });

  it('resolves courseUid path segment via GSI then updates override', async () => {
    dynamoMock.on(QueryCommand).resolves({
      Items: [{ courseId: { S: '42' }, courseUid: { S: '550e8400-e29b-41d4-a716-446655440000' } }],
    });
    dynamoMock
      .on(GetItemCommand)
      .resolvesOnce({
        Item: {
          tenantId: { S: 'default-tenant' },
          courseId: { S: '42' },
          time: { S: '10:00' },
          capacity: { N: '12' },
          overbookLimit: { N: '0' },
          participants: { L: [{ S: 'Luna' }] },
        },
      })
      .resolvesOnce({ Item: undefined });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const uidPath = '550e8400-e29b-41d4-a716-446655440000';
    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: uidPath, date: '2025-10-01' },
      body: JSON.stringify({
        participants: ['Luna'],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: `/overrides/${uidPath}/2025-10-01`,
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);

    expect(result.statusCode).toBe(200);
    expect(dynamoMock.commandCalls(QueryCommand)).toHaveLength(1);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(1);
    const updateCall = dynamoMock.commandCalls(UpdateItemCommand)[0].args[0].input as UpdateItemCommandInput;
    expect(updateCall.Key?.courseId_date?.S).toBe('42_2025-10-01');
  });

  it('rejects undoing a regular cancellation while an active swap from that origin exists (#453)', async () => {
    process.env.SWAPS_TABLE = 'test-swaps';
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === process.env.COURSES_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            courseId: { S: '1' },
            time: { S: '10:00' },
            capacity: { N: '12' },
            overbookLimit: { N: '0' },
            participants: { L: [{ S: 'Luna' }] },
          },
        });
      }
      if (input.TableName === process.env.OVERRIDES_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            courseId_date: { S: '1_2025-10-01' },
            courseId: { S: '1' },
            date: { S: '2025-10-01' },
            participants: { L: [] },
            cancelledParticipants: { L: [{ S: 'Luna' }] },
            swapped: { L: [] },
            waitlist: { L: [] },
          },
        });
      }
      return Promise.resolve({ Item: undefined });
    });
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        {
          participantId: { S: 'Luna' },
          fromCourseId: { N: '1' },
          fromDate: { S: '2025-10-01' },
          toCourseId: { N: '2' },
          toDate: { S: '2025-09-01' },
          status: { S: 'active' },
        },
      ],
    });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        cancelledParticipants: [],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatch(/erfüllter Tausch/);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });

  it('rejects a cancellation return request while an active swap from that origin exists (#479)', async () => {
    process.env.SWAPS_TABLE = 'test-swaps';
    dynamoMock.on(GetItemCommand).callsFake((input) => {
      if (input.TableName === process.env.COURSES_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            courseId: { S: '1' },
            time: { S: '10:00' },
            capacity: { N: '1' },
            overbookLimit: { N: '0' },
            participants: { L: [{ S: 'Luna' }] },
          },
        });
      }
      if (input.TableName === process.env.OVERRIDES_TABLE) {
        return Promise.resolve({
          Item: {
            tenantId: { S: 'default-tenant' },
            courseId_date: { S: '1_2025-10-01' },
            courseId: { S: '1' },
            date: { S: '2025-10-01' },
            participants: { L: [] },
            cancelledParticipants: { L: [{ S: 'Luna' }] },
            swapped: { L: [] },
            waitlist: { L: [] },
          },
        });
      }
      return Promise.resolve({ Item: undefined });
    });
    dynamoMock.on(QueryCommand).resolves({
      Items: [
        {
          participantId: { S: 'Luna' },
          fromCourseId: { N: '1' },
          fromDate: { S: '2025-10-01' },
          toCourseId: { N: '2' },
          toDate: { S: '2025-09-01' },
          status: { S: 'active' },
        },
      ],
    });
    dynamoMock.on(UpdateItemCommand).resolves({});

    const event: APIGatewayProxyEvent = {
      pathParameters: { courseId: '1', date: '2025-10-01' },
      body: JSON.stringify({
        cancelledParticipants: ['Luna'],
        waitlist: ['Luna'],
      }),
      headers: {},
      multiValueHeaders: {},
      httpMethod: 'PUT',
      isBase64Encoded: false,
      path: '/overrides/1/2025-10-01',
      queryStringParameters: null,
      multiValueQueryStringParameters: null,
      stageVariables: null,
      resource: '',
      requestContext: {} as any,
    };

    const result = await handler(event);
    expect(result.statusCode).toBe(400);
    expect(JSON.parse(result.body).error).toMatch(/Rücknahme|erfüllter Tausch/);
    expect(dynamoMock.commandCalls(UpdateItemCommand)).toHaveLength(0);
  });
});
