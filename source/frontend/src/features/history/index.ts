export { TransactionHistoryPanel, TxList } from "./components/TransactionHistoryPanel";
export { listHistory, saveTxDetails, SEPOLIA, type TxDetails, type TxRecord, type TxStatus } from "./api";

/** Mittens' starter prompts on this screen. */
export const historyPrompts = ["How do I view transaction details?", "How can I find a specific transaction?", "What do transaction statuses mean?", "How do I check failed transactions?", "Can I filter transactions by date?", "How do I view my total expenditure?"];
