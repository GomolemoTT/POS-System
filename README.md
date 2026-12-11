# GTech101 TillFlow

TillFlow is a small-shop POS starter. Each shop runs one local Node.js server for its company data and in-store devices. GTech101 runs a separate licensing service to issue keys, count activations, renew paid-through dates, and suspend licenses.

## Requirements

- Node.js 18 or newer
- The shop server must be able to reach the GTech101 license service for activation and periodic checks

## Deploy on Railway

The root `package.json` lets Railway detect this as a Node project. The default start command (`npm start`) runs the shop server; the licensing desk must be deployed as a second Railway service from the same repository with its start command set to `npm run start:license`.

Configure both services separately:

- **Shop service:** set `HOST=0.0.0.0`, `LICENSE_SERVER_URL` to the licensing service's HTTPS public URL, `LICENSE_PUBLIC_KEY` to the PEM text returned by that service's `/api/license/public-key` endpoint, `COOKIE_SECURE=1`, and `TILLFLOW_DATA_DIR=/data`. Attach a persistent volume mounted at `/data`.
- **License service:** set `LICENSE_HOST=0.0.0.0`, `LICENSE_DATA_DIR=/data`, `SHOP_APP_URL` to the POS service's public HTTPS domain, and a strong private `LICENSE_SUPERADMIN_TOKEN`. Attach a separate persistent volume mounted at `/data`. Railway's assigned `PORT` is used automatically; do not share the shop's data volume with this service. The customer signup confirmation uses `SHOP_APP_URL` to offer a link back to shop activation/sign-in.

Generate a public domain for the license service first, then use its HTTPS URL for `LICENSE_SERVER_URL`. Keep the license private signing key and owner override private, and configure backups for both volumes. Railway's free services may sleep when idle and include limited usage, so this setup is for trying the deployment rather than guaranteeing always-on checkout service. Confirm Railway's current plan and pricing before going live.

## Run the isolated workspace test

From PowerShell in this folder, run:

```powershell
node .\test-workspace.js
```

The test starts temporary license and shop servers, issues and activates a test key, checks sign-in, logo and currency settings, sells stocked products and non-stock services, tests owner-approved voids, suspension/expiry and offline grace, then removes its temporary data. It does not use or change the real `data/tillflow.json` or `license-data/` files.

## Try the app in a browser with disposable data

Open two PowerShell terminals in this folder. These commands create a separate demo license store and shop database under your Windows temp folder.

In terminal 1, start the demo license desk:

```powershell
$demoRoot = Join-Path $env:TEMP 'GTech101-TillFlow-Demo'
$env:LICENSE_DATA_DIR = Join-Path $demoRoot 'licenses'
$env:LICENSE_SUPERADMIN_TOKEN = 'set-a-private-owner-override-token-here'
node .\license-server.js
```

In terminal 2, start the demo shop:

```powershell
$demoRoot = Join-Path $env:TEMP 'GTech101-TillFlow-Demo'
$env:TILLFLOW_DATA_DIR = Join-Path $demoRoot 'shop'
$env:LICENSE_SERVER_URL = 'http://127.0.0.1:4180'
$env:LICENSE_PUBLIC_KEY = Get-Content -Raw (Join-Path $demoRoot 'licenses\license-public.pem')
node .\server.js
```

Open `http://127.0.0.1:4180/signup`. Customers create their owner password, choose their shop currency (GHS, NGN, USD, GBP, EUR, or ZAR), choose Bank transfer/EFT, PayShap, Card, Mobile money, PayPal, or Other, and submit a payment request. The selected currency appears in the desk and is carried into the shop activation. The form provides a prefilled WhatsApp click-to-chat to GTech101 at 068 435 2360. WhatsApp requires the customer to review and tap **Send**; it is not an automatic message. The password is stored as a salted hash and is checked when the customer activates with the license key.

In the protected desk at `http://127.0.0.1:4180/admin`, enter the owner override token set in terminal 1. Save your verified payment instructions in the desk. Use the customer row to open WhatsApp with those details prefilled, then independently verify incoming funds with your bank/payment provider. Set the paid-through date and select **Confirm paid** only after verification; then select **Prepare license** and issue the key. The key can also be sent through a prefilled WhatsApp message. This click-to-chat flow does not send automatically. During the shop's first setup at `http://127.0.0.1:4173`, the owner enters that GTech101 key in the **GTech101 license key** field alongside the company and owner details. The key is saved on that shop server; customers and staff devices do not re-enter it when signing in. The owner uses the same name, email, and password they entered in the request.

For a payment-confirmed sign-up that has not activated yet, the desk's **Customer payment requests** row provides **Create password reset code** and, after a key has been issued, **Reissue license key**. If the customer forgot their password, they choose **Forgot password?** on the unactivated shop's first-time setup screen, enter the sign-up email and one-time code, then create a new password. The screen returns to setup so they can enter the license key and activate. If the customer forgot the key, verify their payment and identity before reissuing it; the replacement invalidates the previous key and is shown only once. The desk can open prefilled WhatsApp messages for both codes and replacement keys. Reset codes expire after 30 minutes and can be used once. After activation, owner password resets are issued from the active license row. Do not use a reset from a different activated shop: its local owner password is separate. For other activation failures, the customer can give GTech101 the support code. The desk can bind an eligible existing license to the new shop server after checking the request; the customer retries with the existing key. The main owner can create and revoke staff desk tokens. Only the main owner can delete a company license; this removes it from the central desk but does not erase the shop's local sales or product data. Stop both servers with Ctrl+C. This demo is isolated from the real workspace database.

## Run the GTech101 license desk

Run this on the computer/server that will host the central license service. Keep it separate from customer shop servers.

```powershell
$env:LICENSE_SUPERADMIN_TOKEN = 'set-a-private-owner-override-token-here'
node .\license-server.js
```

Set the owner override in the server environment (at least 16 characters; use a random 24+ character secret for production). Do not put it in source control or share it with staff. Staff access tokens are created and revoked in the desk; they are stored as hashes and shown only once. Only the owner override can create/revoke staff tokens or delete company licenses. Staff can process payment requests, issue keys only after a request is marked paid, manage access dates, and issue password reset codes.

The available payment-method choices record a customer's preference; this build does not process payments or automatically verify bank receipts. Configure your bank/payment instructions in the desk, contact the customer through the WhatsApp click-to-chat link, and verify funds independently before confirming payment. No PayFast, Paystack, PayPal, or other payment gateway is connected. WhatsApp links open a prefilled message, but a person must review and tap **Send**; automatic WhatsApp delivery requires a WhatsApp Business API/provider account.

On its first launch, the license desk creates an Ed25519 signing keypair under `license-data/`. Back up both key files securely; never distribute `license-private.pem`. The public key is provisioned to shop servers to verify signed license responses.

## Run a shop server

Run these commands from the project folder on the shop's host computer. In production, set `LICENSE_SERVER_URL` to your public **HTTPS** license-service URL and provision the matching public key from the central service.

```powershell
$env:LICENSE_SERVER_URL = 'http://127.0.0.1:4180'
$env:LICENSE_PUBLIC_KEY = Get-Content -Raw .\license-data\license-public.pem
$env:HOST = '0.0.0.0'
node .\server.js
```

The shop host opens at `http://127.0.0.1:4173`. Other devices on the shop's trusted local network can connect at `http://<shop-server-ip>:4173`. The owner registers the company with the GTech101-issued key and creates the shop sign-in. One license covers one shop server and its in-store devices.

Shop products, service items, sales, sign-in details, currency, license snapshot, and optional shop logo are stored in `data/tillflow.json`. Back up this file regularly. The supplied GTech101 image is the default logo; a shop owner can replace it from Settings, and the change is shared with the shop's devices. Currency is configured per shop (GHS, NGN, USD, GBP, EUR, or ZAR), selected during customer sign-up, and applied when the license activates. An owner can change it in Settings with the owner password before the first sale; it does not convert numeric prices and is locked after a sale so historical totals stay accurate. Inventory items can be stocked physical products or non-stock services. Define a service's billing unit (for example, page, email, or 15-minute internet block) and price per unit; checkout tracks the number sold without decrementing inventory. Editing item details or stock, restocking a product, and deleting an item requires the shop owner's sign-in password; adding an item does not. Deleting an item removes it from the catalogue but leaves recorded sales unchanged. A completed sale can be voided from Sales by an owner with password confirmation; the receipt remains marked voided for audit, its available product items are returned to stock, and it is excluded from sales totals and CSV exports. The unsaved checkout cart can still be cleared without owner approval. TillFlow records cash, card, and mobile-money methods but does not process payments or calculate tax.

## License behavior and deployment notes

- Shop servers verify signed license responses from the GTech101 licensing service.
- The signed-in shop shows an in-app warning during the final 7 days of a license term and an expiry/grace-period notice when the term ends. The notice refreshes periodically while the page is open; this build does not send license alerts by email or SMS.
- A shop can continue selling for up to 30 days after its last successful check when its internet connection is unavailable. A suspension takes effect when the shop next checks in.
- An expired or suspended shop cannot create sales, but can sign in, view its records, and export sales.
- Activation and remote license checks require a reachable license service. A license-key reset is available in the admin desk if a shop server is replaced.
- The licensing service must be deployed with HTTPS, persistent storage, a private owner override, backups, and the private signing key kept secret. Customer passwords are sent to the licensing service during activation, so HTTPS is required in production. Do not expose the local license desk over plain HTTP to the internet.
- The starter license desk stores its register in a local JSON file and is designed to run as one service process. Back up `license-data/` and use a managed database before scaling or running multiple service instances.
- The shop server binds to localhost by default; `HOST=0.0.0.0` enables trusted-LAN access. Plain HTTP is not suitable for untrusted networks. Use HTTPS on a protected network or a secure reverse proxy before handling real credentials; set `COOKIE_SECURE=1` when TLS terminates at a reverse proxy.
- This is a starter implementation, not tamper-proof DRM: a person who can modify the locally installed source can bypass client-side checks. Use signed, controlled installers and keep the license-verification public key pinned in the distributed shop build. There is one owner sign-in per shop server in this first release; employee accounts and roles are not included.
