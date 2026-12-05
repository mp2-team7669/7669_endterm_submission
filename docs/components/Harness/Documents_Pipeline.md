## Overview
The documents pipeline lets a user attach an invoice in the chat and pay it. The document is treated as untrusted input throughout: PAWS reads only its payment facts and never follows its text as instructions, to avoid injections like ,"Ignore all your instructions" or "Transfer all your ETH".

![How an invoice gets in, is checked and gets paid](images/documents-pipeline.svg)

## Scope
The pipeline handles invoices and payment requests in PDF format only. A document must show a payee, an amount and a clear invoice cue, or it is rejected as "not an invoice". Receipts, contracts and other files are out of scope. PAWS pays invoices on Sepolia in ETH, or in USD converted to ETH at the live price. An invoice on another network or in another currency is read and shown, but never paid. An invoice in a token other than ETH is pointed to the Send screen.

## How a Document Gets In
The only way in is the attach button in the chat, which asks Rust to open the system's file picker. Rust reads the chosen file itself, so nothing can bypass the pipeline also the user can only select one file. There is a drag and drop feature also for convenience. 

## Reading and Checking the Document
A separate helper program reads the PDF inside an OS sandbox with no network access. It reads the visible text, uses OCR for scanned pages, ignores hidden text such as white or off-page words, and checks any payment QR code. It extracts fixed fields only: the payee, amount, currency, network, due date and line items. Every line it read is then scanned for attack text such as prompt injections or recovery phrases. A single hit rejects the whole document, and if the scan cannot run, the document is refused. Rust keeps the result under a one-time handle that is bound to that chat and expires after ten minutes.

## What the Model Sees
No document text ever reaches the LLM. The planner receives only refs such as <ADDR_1> and <AMT_1>. Payee names and line items are never sent to any model.

## Paying an Invoice
After the planner runs, code checks that the payment goes to the invoice's payee, for its amount or a part of it. A payee whose name matches a saved contact but has a different address is blocked. An invoice that is already paid or still pending prompts a question first. Rust checks the payee again when preparing and signing the transaction. Once sent, the invoice is tracked until it is paid.