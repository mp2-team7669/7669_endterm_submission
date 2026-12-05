# PAWS demo

**Demo video:** [watch on Google Drive](https://drive.google.com/drive/folders/1OSznKw2n3vnrZ_PocoGCE3aNJB28sm7V?usp=sharing)

PAWS is a self-custody crypto wallet you control by chatting. You type or say what you want ("send 20 USDC to Alice
tomorrow", "swap half my ETH to DAI") and the agent prepares the transaction. Nothing is signed until you have reviewed
the decoded transaction yourself.

Between your message and the signer sits a security harness of local models and fixed checks:

- **Privacy:** addresses, names and amounts are masked before anything reaches the LLM. Requests go to an attested NEAR AI
  model over Tor and can be paid for anonymously through zkAPI.
- **Injection defence:** a prompt guard checks your input and a tool guard checks tool outputs and attached documents.
- **Alignment:** an alignment check makes sure the agent's plan matches what you asked for.
- **Wallet-side checks:** the Rust signer decodes every transaction and applies your spending policy before it signs.

The wallet also supports batch and scheduled payments, swaps, stealth addresses, privacy pools, gift and payment links,
and voice input.
