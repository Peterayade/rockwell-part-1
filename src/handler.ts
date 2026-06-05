import { SQSEvent, SQSRecord } from "aws-lambda";
import { ShopifyOrder, ErpSalesOrder, ErpLineItem, SkuMapping } from "./types";
import { validateOrder } from "./services/validator";
import { getOrder, createOrderRecord, updateOrderPhase } from "./services/dynamo";
import { getSkuMappings, createSalesOrder } from "./services/erp-client";

/**
 * Lambda handler that processes Shopify orders from an SQS queue.
 *
 * Flow:
 * 1. Parse order from SQS message
 * 2. Validate order data
 * 3. Check if order already exists in DynamoDB (idempotency)
 * 4. Look up SKU mappings from ERP
 * 5. Create sales order in ERP
 * 6. Update order phase in DynamoDB
 */
export async function handler(event: SQSEvent): Promise<void> {
  for (const record of event.Records) {
    await processRecord(record);
  }
}

async function processRecord(record: SQSRecord): Promise<void> {
  let order: ShopifyOrder;

  // Step 1: Parse the order payload
  try {
    order = JSON.parse(record.body);
  } catch (err) {
    console.error("Failed to parse SQS message body:", record.body);
    return;
  }

  console.log(`Processing order ${order.orderId} from store`);

  // Step 2: Validate the order
  const validation = validateOrder(order);
  if (!validation.valid) {
    console.error(`Order ${order.orderId} failed validation:`, validation.errors);
    await updateOrderPhase(order.orderId, "A0", `Validation failed: ${validation.errors.join(", ")}`);
    return;
  }

  // Step 3: Check for duplicate (idempotency)
  const existingOrder = await getOrder(order.orderId);
  if (existingOrder && existingOrder.phase !== "A0") {
    console.log(`Order ${order.orderId} already processed (phase: ${existingOrder.phase}). Skipping.`);
    return;
  }

  // Create initial record if it doesn't exist
  if (!existingOrder) {
    await createOrderRecord({
      orderId: order.orderId,
      phase: "A0",
      shopifyStore: "rcu",
      phaseStamp: Date.now(),
    });
  }


//The catch block was empty, meaning if sku mappings threw an error it would be ignored and skuMappings would be undefined.
// In production the Lambda not recieve a clear ERP error, meaning it would crash with a generic error message that does not specify the error.
//Found the error by running npm test after the first bug was fixed: 
// surfaces ERP mapping-fetch failures instead of masking them failed 
// Expected pattern: not /Cannot read|undefined|not a function / Received string: Cannot read properties of undefined (reading 'find')
// Found via npm test; used Cursor to find the line, then read the handler before fixing.

  // Step 4: Look up SKU mappings
  let skuMappings: SkuMapping[];
  try {
    skuMappings = await getSkuMappings();
  } catch (err) {
    console.error(`Failed to get SKU mappings for ${order.orderId}:`, err);
    await updateOrderPhase(order.orderId, "A0", `Failed to get SKU mappings: ${(err as Error).message}`);
    return;
  }

  // Step 5: Build and create sales order in ERP
  const erpLineItems: ErpLineItem[] = [];

  for (const lineItem of order.lineItems) {
    const mapping = skuMappings!.find((m) => m.shopifySku === lineItem.sku);
    if (!mapping) {
      console.warn(`No ERP mapping found for SKU: ${lineItem.sku}`);
      continue;
    }

    erpLineItems.push({
      item_id: mapping.erpItemId,
      name: mapping.erpItemName,
      quantity: lineItem.quantity,
      rate: lineItem.price,
    });
  }

  if (erpLineItems.length === 0) {
    await updateOrderPhase(order.orderId, "A0", "No valid line items after SKU mapping");
    return;
  }

  const erpOrder: ErpSalesOrder = {
    customer_name: `${order.shippingAddress.firstName} ${order.shippingAddress.lastName}`,
    reference_number: order.orderNumber,
    line_items: erpLineItems,
    shipping_address: {
      street: order.shippingAddress.address1,
      city: order.shippingAddress.city,
      state: order.shippingAddress.province,
      country: order.shippingAddress.country,
      zip: order.shippingAddress.zip,
    },
  };

  try {
    const erpSalesOrderId = await createSalesOrder(erpOrder);
    console.log(`Created ERP sales order: ${erpSalesOrderId} for order ${order.orderId}`);

// The UpdateOrderPhase function was called without await, causing the function to return before the order phase is updated.
//This causes the Lambda function to return before DynamoDB has finished writing the phase update. SQS sees the job as incomplete, 
// puts the message back in the queue,and Lambda creates a duplicate ERP order on retry, this could cause multiple products to be shipped to one customer,despite ordering one product
//  Found via npm test ("waits for the post-ERP phase update..." and idempotency test); used Cursor to find the line, then read the handler before fixing.
    await updateOrderPhase(order.orderId, "A1");
  } catch (err) {
    console.error(`Failed to create ERP sales order for ${order.orderId}:`, err);
    await updateOrderPhase(order.orderId, "A0", `ERP creation failed: ${(err as Error).message}`);
    return;
  }
}

/**
 * Utility function to look up the current phase of an order.
 */
export async function getOrderStatus(orderId: string): Promise<string | null> {
  const { DynamoDBClient, GetItemCommand } = await import("@aws-sdk/client-dynamodb");

  const client = new DynamoDBClient({
    region: process.env.AWS_REGION || "us-east-1",
    ...(process.env.DYNAMODB_ENDPOINT && {
      endpoint: process.env.DYNAMODB_ENDPOINT,
      credentials: { accessKeyId: "local", secretAccessKey: "local" },
    }),
  });

  const result = await client.send(
    new GetItemCommand({
      TableName: process.env.DYNAMODB_TABLE || "Order-import-rockwell",
      Key: { orderId: { S: orderId } },
    })
  );

  return result.Item?.phase?.S || null;
}
