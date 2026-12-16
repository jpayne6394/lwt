import test from "node:test";
import assert from "node:assert/strict";
import {createCartPolicy,emersonCartRequestAllowed, type CartEdit} from "../src/suppliers/emerson-cart-policy.ts";
import {assertEmersonCartNavigation} from "../src/suppliers/emerson-cart-adapter.ts";

const host="https://www.emersonecologics.com", url=host+"/graphql";
const operation=(field:string)=>JSON.stringify({operationName:"Prepare",query:"mutation Prepare { "+field+" { id } }"});
const cases: [CartEdit,string][]=[["add","addToCart"],["remove","removeCartItem"],["address","createPatientAddress"],["shipping","selectShippingAddress"]];

test("a single cart edit is scoped to its step and cannot be repeated",()=>{
  for(const [edit,name] of cases) {
    const policy=createCartPolicy(edit==="remove");
    assert.equal(policy.accept(url,"POST",operation(name)),false);
    policy.permit(edit);
    assert.equal(policy.accept(url,"POST",JSON.stringify({query:"query ReadCart { cart { id } }"})),true);
    for(const [other,field] of cases) if(other!==edit) assert.equal(policy.accept(url,"POST",operation(field)),false);
    assert.equal(policy.accept(url,"POST",operation(name)),true);
    assert.equal(policy.accept(url,"POST",operation(name)),false);
    policy.permit(edit);
    policy.reset();
    assert.equal(policy.accept(url,"POST",operation(name)),false);
  }
});

test("the controlled test cannot set shipping and normal preparation cannot remove a line",()=>{
  const testOnly=createCartPolicy(true), build=createCartPolicy(false);
  assert.throws(()=>testOnly.permit("address"));
  assert.throws(()=>testOnly.permit("shipping"));
  assert.throws(()=>build.permit("remove"));
  build.permit("add");
  build.deny();
  assert.throws(()=>build.permit("add"));
  assert.equal(build.accept(url,"POST",operation("addToCart")),false);
  assert.equal(build.accept(host+"/checkout/shipping","GET"),false);
});

test("no edit grant can approve a purchase or execute an unknown or compound write",()=>{
  const blocked=[
    "buyNow","submitOrder","orderSubmit","useSavedCard","confirmPayment","mystery","finishShopping","addToCart { id } buyNow",
    "addToCart: newOperation","alias: addToCart","addToCart(approve:true, paymentMethodId:123)",
    "addToCart(input:{action:SUBMIT_ORDER})","addToCart(mode:SUBMIT_ORDER)","addToCart(approve:true)","_newField",
  ].map(operation);
  blocked.push(
    JSON.stringify({operationName:"addToCart"}),
    JSON.stringify({query:"mutation Add { addToCart { id } }",operationName:"Other"}),
    JSON.stringify({query:"mutation Add { addToCart { id } } mutation More { other }"}),
    JSON.stringify({query:"mutation { ...More } fragment More on Mutation { submit }"}),
    JSON.stringify({query:"mutation { addToCart { id } }",variables:{input:{cardOnFile:true}}}),
    JSON.stringify({query:"mutation { addToCart { id } }",extensions:{persistedQuery:{}}}),
    JSON.stringify({query:"query { savedCards { token } }"}),
    "["+operation("addToCart")+","+operation("buyNow")+"]","submit=true","{}","", "{"
  );
  for(const [grant] of cases) for(const body of blocked) {
    assert.equal(emersonCartRequestAllowed(url,"POST",body,grant),false,grant+" fixture "+blocked.indexOf(body));
  }
});

test("a saved card, checkout redirect or unexpected endpoint can never be selected by the cart browser",()=>{
  for(const path of ["/checkout/payment","/checkout?step=payment","/checkout/shipping#confirm","/checkout/shipping?next=pay",
    "/checkout/submit","/shop?redirect=payment","/payment","/api/purchase","/checkout/%70ayment","/api/buy-now","/orders"]) {
    assert.throws(()=>assertEmersonCartNavigation(host+path));
    assert.equal(emersonCartRequestAllowed(host+path,"GET"),false);
    assert.equal(emersonCartRequestAllowed(host+path,"POST",operation("addToCart"),"add"),false);
  }
  for (const endpoint of ["https://other.invalid/graphql",host+"/cart",host+"/graphql?next=checkout","http://www.emersonecologics.com/graphql"]) {
    assert.equal(emersonCartRequestAllowed(endpoint,"POST",operation("addToCart"),"add"),false);
  }
  for(const method of ["PUT","PATCH","DELETE","POST"])assert.equal(emersonCartRequestAllowed(url,method,operation("addToCart")),false);
});
