import { notify } from "./notify.ts"
import { failureReason } from "./failure.ts"
const number = Number(process.env.PR_NUMBER)
if (!Number.isSafeInteger(number) || number < 1) throw Error("Invalid PR number")
await notify(number, failureReason())
