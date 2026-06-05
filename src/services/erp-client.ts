import { ErpSalesOrder, SkuMapping } from "../types";

const ERP_BASE_URL = process.env.ERP_API_URL || "https://erp-api.example.com";
const ERP_API_KEY = process.env.ERP_API_KEY || "";

/**
 * Fetches all SKU mappings from the ERP system.
 * The ERP returns mappings in pages of 50.
 */
export async function getSkuMappings(): Promise<SkuMapping[]> {
  const allMappings: SkuMapping[] = [];
  let page = 1;
  let hasMore = true;

  while (hasMore) {
    const response = await fetch(`${ERP_BASE_URL}/item-mappings?page=${page}&per_page=50`, {
      headers: {
        Authorization: `Bearer ${ERP_API_KEY}`,
        "Content-Type": "application/json",
      },
    });

    if (!response.ok) {
      throw new Error(`ERP API error: ${response.status} ${response.statusText}`);
    }

    const data = (await response.json()) as { mappings: SkuMapping[] };
    allMappings.push(...data.mappings);

//The bug: >50 should be >=50 because if a page returns exactly 50 mappings pagination would stop early causing ignored SKU on following pages.
//Any SKU that lives on a page with exactly 50 mappings would never be fetched, the handler would have no mapping for it and create an incomplete order
//or no order without any indication of an error
//Found by running npm test: 
// fetches every page of SKU mappings, including a full final-page boundary (expected true, recieved false)
// used Cursor to locate the relevant file and line,then read through the pagination logic before applying the fix

    hasMore = data.mappings.length >= 50;

    page++;
  }

  return allMappings;
}

/**
 * Creates a sales order in the ERP system.
 * Returns the ERP sales order ID on success.
 */
export async function createSalesOrder(order: ErpSalesOrder): Promise<string> {
  const response = await fetch(`${ERP_BASE_URL}/sales-orders`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${ERP_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(order),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Failed to create sales order: ${response.status} - ${errorBody}`);
  }

  const result = (await response.json()) as { salesOrderId: string };
  return result.salesOrderId;
}
