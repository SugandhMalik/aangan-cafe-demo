# Aangan Cafe — PerfectManus Demo Replica

A self contained demo of the PerfectManus QR table ordering system.
One Node.js file, no dependencies, no database. All data lives in memory
and resets when the server restarts, which keeps the demo clean.

## Run locally

    node server.js

Then open:

- Guest side: http://localhost:3102/?table=D1 (tables D1 to D4 Indoor, G1 to G4 Garden)
- Staff side: http://localhost:3102/kitchen

Staff codes (same as the live system): Kitchen and Counter 2345,
Manager 3456, Owner 1234. One staff link, the code opens the right view.

## Deploy on Render

render.yaml is included. Create a Web Service from this folder, runtime
Node, start command `node server.js`. No build step. Render sets PORT
on its own and server.js reads it.

## Razorpay test mode (optional)

Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in the service environment
and the guest pay sheet offers Pay with Razorpay, in test mode, with
server side signature verification before anything is marked paid.
With neither variable set, the pay sheet quietly notes that online
payment is not configured yet and the in app demo payment carries on.

## WhatsApp bills

Bills are sent by tap: WhatsApp opens with the guest's number and the
full bill text ready, and a person presses send. Upgrade path: a
WhatsApp Business provider API (for example Meta Cloud API through a
provider) could post the same bill text automatically per cafe.

## What is inside

- public/index.html + app.js: the guest side (welcome hub, menu, orders, chat, pay)
- public/kitchen.html + staff.js: the staff side (kitchen, manager, owner)
- public/assets/dishes: dish photos, all self hosted
- server.js: the whole backend, in memory state with seed data

Seed data includes 25 dishes with photos, 29 days of past orders so the
owner dashboard chart and monthly profit report show real shapes, five
staff members for attendance, and starting expenses.
