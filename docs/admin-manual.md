# Customer Support Manual — BSPC Savings Platform

A plain-language guide for **non-technical customer support staff**. No coding or engineering knowledge needed.

If you need deploy steps, server settings, or developer commands, see `docs/deployment.md` (technical team only).

---

## 1. What the platform does (in simple terms)

Customers connect their crypto wallet and deposit **USDC** (a US-dollar crypto token on the Ethereum network). The platform then:

1. **Watches the customer's wallet automatically** — it checks the wallet for USDC deposits several times an hour, every hour of the day.
2. **Confirms each deposit** — every 4 hours it matches deposits against the actual blockchain records, so what the customer sees is verified, not just estimated.
3. **Pays interest automatically** — interest is calculated from our published rate table and added to the customer's balance **6 times a day** (every 4 hours: 00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC).
4. **Collects deposited funds when permitted** — once a customer authorizes the platform (approves it in their wallet), the system can automatically gather the USDC into the platform's treasury. This is normal and expected.

Everything in that list runs **by itself on a schedule**. Nobody has to press a button.

---

## 2. The customer journey (what a customer does)

| Step | What happens | Who does it |
| :--- | :--- | :--- |
| 1. Connect | Customer connects their wallet on the **Connect** page and signs a one-time message to prove it's their wallet. | Customer |
| 2. Deposit | Customer sends USDC into their own wallet (from an exchange or another wallet). | Customer |
| 3. Authorize | Customer taps **Authorize** and approves a one-time permission in their wallet so the platform can collect funds later. | Customer |
| 4. Wait | Balances, deposit verification, and interest start appearing automatically. | Automatic |
| 5. Earn | Interest is credited 6 times a day based on their deposit amount and their rate tier. | Automatic |
| 6. Collect | The platform gathers authorized USDC to its treasury on a regular cycle. | Automatic |

> **Key phrase for customers:** *"Once you connect and authorize, everything is automatic — we check your wallet, verify your deposits, and add interest six times a day."*

---

## 3. Where to look in the Admin Portal

Sign in at the admin **Login** page (email and password — wallet login never gives admin access).

| Page | What it's for | When you use it |
| :--- | :--- | :--- |
| **Users** | Find a customer, see their deposit balance, authorization status, and account state. | Every "where is my money" question |
| **VIP Tiers** | The official **interest rate table** (rates by deposit amount). | "What interest rate do I get?" |
| **Collection Records** | History of funds collected from customer wallets. | "Did you collect my deposit yet?" |
| **USDC Change Records** | Log of USDC movements the system has recorded. | Tracing a specific deposit |
| **Withdrawals** | Customer withdrawal requests waiting for review. | "Where is my withdrawal?" |
| **Revenue** | Platform earnings overview. | Internal reporting |
| **Security** | Sessions and account security controls. | Suspicious login reports |
| **Customer Service** | Live chat with customers inside the platform. | Any chat conversation |

The customer's own screen (**/dashboard** in the app) shows the same story to them: their balance, verified deposits with transaction links, interest history, and a countdown to the next interest run. If they can see it there, it's real.

---

## 4. Words you'll see (and what they mean)

| Term on screen | Plain meaning |
| :--- | :--- |
| **Authorized** | The customer has approved the platform to collect their USDC. Everything can run automatically. |
| **Authorization pending** | The customer still needs to tap Authorize in their wallet. Interest still accrues, but collection can't run yet. |
| **Detected** | We noticed a deposit appear in their wallet. |
| **Verified** | We matched that deposit to the real blockchain record — confirmed, not just a guess. |
| **Confirmed / credited** | A transfer or an interest payment is final. |
| **Pending** | Still processing or waiting for blockchain confirmations. |
| **Allowance** | How much the customer has approved the platform to collect. |
| **Interest balance** | Interest earned so far and available to the customer. |
| **4-hour cycle / slot** | One of the six interest runs each day (UTC). |
| **Slot key** (e.g. `2026-12-30-S3`) | The label for a specific run — useful when escalating. |

---

## 5. Common customer questions — ready answers

**"Is my deposit safe / did you receive it?"**
> Your deposit stays in your own wallet until you authorize collection. We monitor your wallet continuously and verify each deposit against the blockchain — you can see every verified deposit with its transaction link on your dashboard.

**"Why do I have to authorize?"**
> Authorizing is a one-time approval in your own wallet that lets the platform collect deposited funds automatically. Without it, deposits are still tracked and interest still accrues, but automatic collection can't proceed.

**"How much interest do I earn?"**
> Interest depends on your deposit amount and your rate tier. The current rates are on the VIP Tiers table in our system — always quote the **official table**, never a number from memory. Interest is added **six times a day, every 4 hours**.

**"I don't see my interest yet."**
> Interest is credited every 4 hours (00:00, 04:00, 08:00, 12:00, 16:00, 20:00 UTC). If the last run was less than 4 hours ago, ask them to wait for the next cycle. Also confirm their deposit balance is above zero and their account is active.

**"My dashboard is empty / shows no data."**
> Check: (1) they are connected with the same wallet that holds the deposit, (2) they completed the Connect/sign-in step, (3) the account is authorized or has a deposit. If all are true, escalate (§7).

**"Has the platform collected my funds yet?"**
> Look at **Collection Records** for their wallet. If nothing is there: their authorization may be missing, their approval amount may be too low, or the last collection cycle hasn't run yet (it runs automatically every few minutes).

**"When will my withdrawal be processed?"**
> Withdrawal requests appear under **Withdrawals** with a status. Explain the current status honestly; approvals follow the finance team's review.

**"Can I change my interest rate?"**
> Rates are set by deposit tier — they change only if the platform updates the VIP Tiers table. Never promise a specific rate or future earnings.

---

## 6. What is automatic vs. what needs a person

**Fully automatic (never escalate these):**
- Balance checks (many times per hour)
- Deposit verification and interest credits (every 4 hours)
- Fund collection for authorized wallets (frequent cycles)
- Countdowns and dashboard updates

**Needs a person:**
- Withdrawal approvals → finance reviewers
- Account suspension or data corrections → operations/admin
- Chat replies → customer service staff
- Anything in §7 → technical team

---

## 7. When (and how) to escalate to the technical team

Escalate only when a customer is affected **and** these checks all fail:

1. Customer is connected with the correct wallet;
2. They completed sign-in (Connect page) and are authorized — or their deposit genuinely exists on-chain;
3. Their dashboard still shows no data, or an error, **for more than one full 4-hour cycle**;
4. **Collection Records** shows no activity despite authorization and a deposit for over an hour;
5. Interest has not been credited for two or more consecutive cycles despite a non-zero deposit.

**Include in every escalation:**
- Customer's wallet address (the `0x…` string)
- What the customer expected vs. what they see
- Screenshots of their dashboard
- Approximate date/time (and timezone) the problem started
- Any slot label visible (e.g. `2026-12-30-S3`) — it tells engineering exactly which run failed

---

## 8. Support do's and don'ts

**Do**
- Answer from what the portal and the customer's dashboard actually show.
- Quote interest rates only from the VIP Tiers table.
- Explain that verification and interest run every 4 hours — set expectations on timing.
- Keep conversation tone calm; most "missing money" reports are timing or wrong-wallet issues.

**Don't**
- **Never ask for** a seed phrase, private key, password, or the customer's signature — the platform never needs them.
- Never promise rates, returns, or processing times that aren't in the official tables/schedules.
- Never tell a customer funds were "collected" unless **Collection Records** shows it.
- Never attempt fixes in the admin portal you haven't been trained on (rate edits, suspensions, sweep controls) — route to the right team.
- Never share internal screenshots, other customers' data, or this manual outside the support team.

---

## 9. Quick glossary for scripts

- **USDC** — the dollar-pegged crypto token customers deposit.
- **Wallet** — the customer's own crypto app (e.g. Bitget/MetaMask) where their funds live.
- **Deposit** — USDC the customer holds in their connected wallet.
- **Interest** — earnings credited to their balance 6× a day from the rate table.
- **Authorization** — the customer's one-time in-wallet approval for fund collection.
- **Collection** — the automatic transfer of approved USDC to the platform treasury.
- **Blockchain / Etherscan** — the public record; every verified transaction has a link customers can open themselves.

---

*For schedules, data fields, and system design, see `docs/architecture.md`. For deployment and server configuration, see `docs/deployment.md` (technical team).*
