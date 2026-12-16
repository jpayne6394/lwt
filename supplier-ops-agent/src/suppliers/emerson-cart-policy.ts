import { Kind, parse, visit } from "graphql";

// This is a filter on requests made by the supplier UI. It never sends a request
// and cannot accept a new operation, URL, script or approval from a user or model.
// Unknown operations stop here. Accepted forms require separate supplier validation.
const edits = {
  add: ["addToCart", "addCartItem"],
  remove: ["removeFromCart", "removeCartItem"],
  address: ["addPatientAddress", "createPatientAddress"],
  shipping: ["selectShippingAddress", "setShippingAddress", "setShippingAddressId"],
} as const;
export type CartEdit = keyof typeof edits;
type Action = CartEdit | "read";
const reserved = /payment|creditcard|debitcard|savedcard|cardtoken|cardonfile|wallet|placeorder|submitorder|createorder|ordercreate|orderplace|checkoutcomplete|completecheckout|purchase|buynow|paypal|stripe|charge|finalize|authorize|transaction|invoice|submitcheckout|confirmorder|processorder/i;
const financial = (value:string) => reserved.test(value.replace(/[^a-z\d]/gi, ""));
const instruction = /^(?:action|operation|query|redirect|callback|command|execute|submit|pay|card|cvv|cvc|pan|approve|approved|checkoutNow|script|cardNumber)$/i;
const portal = (url:URL) => ["emersonecologics.com","www.emersonecologics.com"].includes(url.hostname);

function checkVariables(value:unknown, depth=0): boolean {
  if (depth>20) return false;
  if (typeof value==="string") return !financial(value) && !instruction.test(value);
  return value === null || typeof value !== "object" || Object.entries(value).every(([k,v]) =>
    !financial(k) && !instruction.test(k)
      && checkVariables(v,depth+1));
}

function classifyOperation(body:string): Action | undefined {
  if (!body || body.length > 250_000) return;
  const envelope = JSON.parse(body);
  if (!envelope || Array.isArray(envelope) || typeof envelope.query !== "string"
    || Object.keys(envelope).some(k => !["query","operationName","variables"].includes(k))
    || !checkVariables(envelope.variables)) return;
  // Parse the actual document. A label alone, a persisted hash or the first
  // member of a batch cannot establish what the server will execute.
  const doc = parse(envelope.query,{noLocation:true,maxTokens:10_000});
  const ops = doc.definitions.filter(d => d.kind===Kind.OPERATION_DEFINITION);
  if (ops.length!==1 || doc.definitions.some(d=>d.kind!==Kind.OPERATION_DEFINITION && d.kind!==Kind.FRAGMENT_DEFINITION)) return;
  const op = ops[0];
  if (envelope.operationName!=null && envelope.operationName!==op.name?.value) return;
  let unsafe=false;
  visit(doc,{
    Name(node){ if (financial(node.value) || instruction.test(node.value)) unsafe=true; },
    StringValue(node){ if (financial(node.value) || instruction.test(node.value)) unsafe=true; },
    EnumValue(node){ if (financial(node.value) || instruction.test(node.value)) unsafe=true; },
  });
  if (unsafe) return;
  if (op.operation==="query") return "read";
  if (op.operation!=="mutation" || op.selectionSet.selections.length!==1) return;
  const field = op.selectionSet.selections[0];
  if (field.kind!==Kind.FIELD || field.alias || field.directives?.length || op.directives?.length) return;
  for (const key of Object.keys(edits) as CartEdit[]) {
    if (edits[key].some(name=>name===field.name.value)) return key;
  }
}

export function classifyEmersonCartRequest(value:string, method:string, body=""): Action | undefined {
  try {
    const url=new URL(value);
    if (url.protocol!=="https:" || url.username || url.password || url.port) return;
    const path=decodeURIComponent(url.pathname);
    if (/%|\\/.test(path) || financial(path) || /\/(?:pay|payments?|orders?|buy|purchase|review|confirm|submit|complete|cards?)(?:\/|$)/i.test(path)) return;
    if (/^\/checkout(?:\/|$)/i.test(path) && (!/^\/checkout(?:\/shipping)?\/?$/.test(path) || url.search || url.hash)) return;
    for (const [key,val] of url.searchParams) {
      if (/^(?:action|mutation|command|redirect|returnTo|next|purchase|pay|submit|execute|operationName)$/i.test(key) ||
        financial(key) || financial(val) || /\bmutation\b/i.test(val)) return;
    }
    if (["GET","HEAD","OPTIONS"].includes(method) && !body) return "read";
    if (method!=="POST" || !portal(url) || !/^\/(?:api\/)?graphql\/?$/.test(url.pathname) || url.search || url.hash) return;
    return classifyOperation(body);
  } catch { return; }
}

export function emersonCartRequestAllowed(value:string,method:string,body="", edit?:CartEdit):boolean {
  const action=classifyEmersonCartRequest(value,method,body);
  return action==="read" || (!!edit && action===edit);
}

// Scoped to a single cart browser. Each specific edit permits at most one
// matching mutation. Navigation ends any unused grant.
export function createCartPolicy(test:boolean) {
  let permitted: CartEdit | undefined;
  let refused=false;
  return {
    get refused(){ return refused; },
    permit(edit:CartEdit){
      if (refused || (test ? edit==="shipping" || edit==="address" : edit==="remove")) throw Error("Cart operation not authorized");
      permitted=edit;
    },
    reset(){ permitted=undefined; },
    deny(){ refused=true; permitted=undefined; },
    accept(value:string,method:string,body=""){
      if (refused) return false;
      const action=classifyEmersonCartRequest(value,method,body);
      if (action==="read") return true;
      if (!refused && action && action===permitted) { permitted=undefined; return true; }
      return false;
    },
  };
}
