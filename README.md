# Electron POS

**A point of sale for your shop that runs on an Android phone or tablet, works
without internet, and keeps your data backed up online.**

Electron POS lets you sell, print receipts, track stock, manage suppliers and
customers, sell airtime, and see how your shop is doing, all from one app.
Every sale is saved on the phone first, so the till keeps working when the
internet or electricity goes. When you are back online, everything is backed up
automatically.

---

## Contents

1. [What you need](#1-what-you-need)
2. [Getting started](#2-getting-started)
3. [Signing in](#3-signing-in)
4. [Who can do what](#4-who-can-do-what)
5. [Selling](#5-selling)
6. [Products and stock](#6-products-and-stock)
7. [Buying stock: suppliers, orders and GRVs](#7-buying-stock-suppliers-orders-and-grvs)
8. [Customers and quotations](#8-customers-and-quotations)
9. [Selling airtime](#9-selling-airtime)
10. [Reports](#10-reports)
11. [Currency: USD and ZiG](#11-currency-usd-and-zig)
12. [Keeping your data safe](#12-keeping-your-data-safe)
13. [Your licence](#13-your-licence)
14. [Questions and problems](#14-questions-and-problems)

---

## 1. What you need

- **An Android phone or tablet.** A tablet is easier at a busy counter.
- **A Bluetooth receipt printer** (optional). Most 58 mm and 80 mm thermal
  printers work.
- **Internet** only for:
  - activating your licence,
  - backing up online (it happens on its own whenever you are connected).

  Selling, printing and stock work fully offline.
- **A licence key** from your Electron POS supplier (see [Your licence](#13-your-licence)).

---

## 2. Getting started

### Step 1: Install the app
Install the Electron POS app your supplier sends you. If Android warns about
installing apps from outside the Play Store, allow it for this app.

### Step 2: Activate your licence
1. Open the app. The **Activate Licence** screen shows **Your Device ID**.
2. Send that Device ID to your supplier (copy it, or take a photo).
3. Your supplier sends back a **licence key**. Paste it in and tap **Activate**.

The key works only on this phone.

### Step 3: Create the owner account
1. On the sign-in screen, tap **Register**.
2. Enter your full name, email address, phone number and a password.

This is the shop's **owner** account. It can do everything, including adding
staff, backups and settings. The same email and password also switch on your
online backup.

> Adding a **second owner** later needs an existing owner to approve it with
> their own email and password. This stops anyone at the counter from making
> themselves an owner.

### Step 4: Set up your shop
Do these once, from the side menu:

| Where | What to fill in |
|---|---|
| **Accounts Settings → Company Details** | Shop name, address, phone, TIN and VAT number. These appear on receipts and quotations. |
| **Accounts Settings → Configure Printers** | Turn on the printer, tap scan, pick it from the list and print a test receipt. |
| **Products → Categories** | Groups such as *Drinks*, *Bread* or *Hardware*. |
| **Products → Product List** | Your products, with selling price, cost price and stock on hand. |
| **Users → View Users** | Your managers and cashiers. |

You're ready to sell.

---

## 3. Signing in

The sign-in screen has two tabs:

- **Admin:** owners and managers sign in with their **email and password**.
- **Cashier:** cashiers sign in with their **phone number and passcode** (up to 6
  digits).

**You stay signed in.** Closing the app, or the phone closing it in the
background, doesn't sign you out. You go straight back to where you were. Tap
**Sign out** when you leave the till, especially on a shared phone.

**Too many wrong tries:** after 5 wrong passwords or passcodes, the app makes
you wait before trying again: 30 seconds at first, then longer each time, up
to an hour. This stops anyone from guessing a cashier's passcode. A correct
sign-in clears the count. So does an hour with no wrong tries.

---

## 4. Who can do what

| | Owner | Manager | Cashier |
|---|:---:|:---:|:---:|
| Sell and print receipts | ✅ | ✅ | ✅ |
| Void a sale | ✅ | ✅ | ❌ |
| See products and prices | ✅ | ✅ | ✅ (read-only) |
| See cost prices | ✅ | ✅ | ❌ |
| Add or edit products, add stock, write off stock | ✅ | ✅ | ❌ |
| Suppliers, purchase orders, GRVs | ✅ | ✅ | ❌ |
| Customers and quotations | ✅ | ✅ | ❌ |
| Reports and sales history | ✅ | ✅ | ❌ |
| Company details, printers | ✅ | ✅ | ❌ |
| Add or remove staff | ✅ | ❌ | ❌ |
| Backups and online sync | ✅ | ❌ | ❌ |

Cashiers see only the products list, the cart and checkout, so the till stays
simple and your figures stay private.

---

## 5. Selling

1. Open **Products**, then tap items to add them to the cart. Search by name or
   SKU.
2. Open the **Cart**, check the quantities and go to **Checkout**.
3. Optionally pick the **customer** (leave it on *Walk-in customer* for
   ordinary sales). Their name prints on the receipt, and the sale counts
   towards them in **Top Customers**.
4. Choose how the customer pays:
   - **Cash:** enter the amount given, and the app works out the change.
   - **EcoCash:** enter the customer's EcoCash number.
5. Complete the sale. The receipt prints if a printer is connected.

**If something goes wrong:**
- *The sale couldn't be saved:* you'll see a clear message and **the cart is
  kept**, so you can try again. Nothing is half-saved.
- *The receipt didn't print* (printer off, out of paper): the sale **is
  saved**. Reprint it from **Sales**.

**Sales** lists past sales. Filter by today, yesterday, the last 7 days, this
month or all time. Tap a sale to see its details, and use **Reprint** for
another copy of a receipt.

### Voiding a sale
To cancel a sale that was rung up by mistake or refunded, open it in **Sales**
and tap **Void** (owners and managers only). After you confirm:
- the sale stays in the list, marked **Voided**, so there is a record of it;
- its items **go back into stock**;
- it no longer counts in sales totals, and it appears in the **Voids** report.

A sale can be voided only once, and a void can't be undone.

---

## 6. Products and stock

### Products
Each product has a name, SKU, category, **selling price**, **cost price** (what
you pay for it), unit, VAT group and stock on hand.

Set a **reorder level** to get a **low-stock alert** on the phone when stock
falls to that number.

Keep cost prices up to date. Profit, stock value and write-off reports use them.

### How stock is counted
Stock on hand = **opening stock + goods received (GRVs) + stock added − items
sold − stock written off.**

The app keeps this up to date as you sell. Voiding a sale puts its items
back.

### Adding stock and writing it off
From a product, tap:
- **Add Stock:** stock found or received without a GRV. Add a note saying why.
- **Write Off:** stock that is broken, expired, stolen or used. Add a reason.

Both are kept as a record and appear in **Stock Reports**.

### Checking stock
- **Inventory → Available Inventory:** every product's stock and the total
  value of your stock.
- **Inventory → Stock Enquiry:** look up one product quickly.

> Deleting a product doesn't delete its history. Its past sales and
> write-offs stay in your reports, shown as *Deleted product*.

---

## 7. Buying stock: suppliers, orders and GRVs

- **Inventory → Suppliers:** each supplier's name, contact person, phone
  number, TIN and VAT number.
- **Inventory → Purchase Orders:** what you plan to order, from whom and at
  what cost. Send an order straight to the supplier on **WhatsApp**.
- **Inventory → Goods Received Vouchers (GRV):** record what actually arrived,
  with the supplier's invoice number and whether you paid cash or credit.
  Receiving a GRV **adds the items to stock**.

  To receive a purchase order, open it and receive it as a GRV. An order can
  only be received once, so stock is never counted twice.

> Deleting a supplier keeps its purchase orders. They show the supplier as
> *Unknown*.

---

## 8. Customers and quotations

- **Customers → Create Customer / View Customers:** keep customer details:
  name, phone, address, TIN and VAT number.
- **Customers → Quote Customers:** prepare a quotation and send it to the
  customer on **WhatsApp** or by **email**.

Pick the customer at **Checkout** to link a sale to them. **Sales Reports → Top
Customers** then shows who buys the most.

---

## 9. Selling airtime

The **Airtime** screen handles **Econet** and **NetOne** airtime cards
separately from your shop stock.

- **Add Stock:** the network, denomination, number of cards and, optionally,
  what you paid per card.
- **Record Sale:** how many cards and the price per card.

The screen shows how many cards you have, their value, and each sale's revenue
and profit.

---

## 10. Reports

Everything is under **Reports** in the side menu. Most reports let you pick a
period:
- today, yesterday, this week, this month or last month,
- or your own **From / To** dates.

Every report can be saved as a **PDF** to print, email or send on WhatsApp.

### Z Report & Tax
- **Z report:** the end-of-day cash-up. Sales, tax and totals for the day, by
  payment method.
- **Tax (VAT) report:** VAT collected and net sales for the period.
- **Sales by product,** and **stock & reorder** (what needs ordering).

### Sales Reports
- **X report:** sales so far today (or any period), by payment method and by
  cashier, including voids. Use it to check the till mid-shift.
- **Sales by category:** which kinds of products earn the most.
- **Busiest times:** sales by hour and by day of the week. Useful for planning
  staff.
- **Voids:** every voided sale, when, and for how much.
- **Top customers:** sales per customer, with walk-in sales shown separately.

### Stock Reports
- **Stock movement:** for each product, what came in (GRVs, stock added) and
  what went out (sold, written off), plus a full list of movements.
- **Write-offs:** what was written off, why, and what it cost you.
- **Dead & slow stock:** products in stock that haven't sold in 30, 60 or 90
  days, and how much money is tied up in them.
- **Purchases by supplier:** how much you bought from each supplier, cash and
  credit.

### Inventory Valuation
What the stock on your shelves is worth **today**:
- at **cost** (what you paid) and at **selling price** (what it would sell for),
- the **potential profit** and margin,
- a breakdown **by category**, and your highest-value products.

It also warns you about:
- products showing **negative stock** (more sold than was received). Record the
  missing stock with a GRV or Add Stock;
- products with **no cost price**, which make the value look too low.

**Times and dates** are in the phone's own time, so a sale at 1:30 am counts on
the day it happened.

---

## 11. Currency: USD and ZiG

On the **Dashboard**, switch the display currency between **USD** and **ZiG**.
For ZiG, enter today's exchange rate. Prices, receipts and reports then show in
ZiG at that rate. Switch back to USD at any time, and the saved rate is kept.

---

## 12. Keeping your data safe

Your data is protected in two ways. We recommend using both.

### Online backup (automatic)
When the **owner** signs in, online backup is switched on with the same email
and password. It keeps a copy of your shop's data safe online. From then on,
while the phone has internet:
- new sales and changes upload on their own, shortly after they happen;
- if the internet drops, everything waits on the phone and uploads when the
  connection comes back. Nothing is lost.

**Sync Data** (owner only) shows whether you are online, when you last synced,
and what is waiting to upload. If a record can't be uploaded, it appears
under **Needs review** with the reason.

### Restoring from the online backup
After clearing the app's data, reinstalling, or on a **new phone**:
1. Activate the licence and sign in as the **owner**, with the same email and
   password as before. Registering again with the same details is fine.
2. Open **Sync Data** and tap **Find my online shops** under *Restore from
   online backup*.
3. Pick your shop (each one shows its number of sales), tap **Restore** and
   confirm.

Your products, stock, sales, customers, suppliers, orders and GRVs come back.
Whatever was on the phone before is replaced. If the internet drops halfway,
the download carries on by itself the next time the phone syncs.

**Not kept online:** staff logins (add them again under **Users**), company
details and printer settings (set them again under **Accounts Settings**),
and airtime.

### Backup file (by hand)
A backup file works without internet, and also keeps staff logins and
settings.

**Backup** (owner only) saves **one file holding all your shop's data**. Send it
to Google Drive, WhatsApp, email or a USB drive. Do this regularly, for
example at the end of each week, and always before changing phones.

To restore, use **Restore backup** and pick the file. After a restore, everyone
signs in again with an account from the backup. A damaged or edited backup
file is refused, so your current data is never replaced with something broken.

> A backup file brings back your **shop data**, not your **licence**. The
> licence always stays with the phone it was issued for.

---

## 13. Your licence

Your licence key is **tied to one phone** and has an **end date**.

- The app reminds you **3 days before** the licence ends. Contact your supplier
  in time to renew.
- When it ends, the app locks on the licence screen until you enter a new key.
  Your data is safe and is all there when you renew.

| Situation | What happens |
|---|---|
| App closed or phone restarted | Nothing. You carry on. |
| App updated or reinstalled | Your key keeps working on the same phone. |
| App data cleared | Your key keeps working on the same phone: enter the same key again. Clearing data deletes the shop data on the phone. Bring it back with **Restore from online backup** or your latest **backup file**. |
| Moving to a **new phone** | You need a new key for the new phone. Send your supplier the new phone's Device ID. |
| Phone **factory reset** | The phone gets a new Device ID, so you need a new key. |
| Phone clock set backwards | The app notices. The phone's date doesn't extend a licence. |

**Keep the phone's date and time set to automatic.** Receipts, reports and the
licence all use it.

---

## 14. Questions and problems

**The receipt didn't print.**
Check the printer is on, charged and has paper, and that Bluetooth is on. Go to
**Configure Printers** and print a test page. The sale is already saved, so
reprint it from **Sales**.

**A cashier can't sign in.**
Check the phone number and passcode with the owner in **Users**. If the app
says *"Too many wrong attempts"*, wait the time shown, or for an hour with no
tries.

**The licence screen says "wrong device".**
The key was made for a different phone. Send your supplier this phone's Device
ID from the licence screen.

**The licence screen says the clock is behind.**
Turn on automatic date and time in the phone's settings, then open the app
again.

**Stock looks wrong / negative.**
Something was sold that was never received in the app. Record it with a **GRV**
or **Add Stock**. **Inventory Valuation** lists every product with negative
stock.

**Sync Data shows items waiting.**
That's normal while you are offline. They upload once you are connected. Items
under **Needs review** show what went wrong. Contact your supplier if they
don't clear.

**I'm changing phones.**
1. On the old phone, let it sync (check **Sync Data** shows nothing waiting).
   Also make a **Backup** file and save it somewhere safe.
2. Install the app on the new phone and send your supplier its **Device ID** for
   a new key.
3. Activate and sign in as the owner. Then either use **Sync Data → Restore
   from online backup**, or **Backup → Restore backup** with your file (which
   also brings back staff logins and settings).

**A sale was rung up by mistake.**
Open it in **Sales** and tap **Void**. Its items go back into stock.

---

*Need help? Contact your Electron POS supplier with your Device ID, which is on
the licence screen.*
