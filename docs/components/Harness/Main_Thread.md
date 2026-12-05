## Overview

This file talks about the Webview's Main Thread which is responsible for the frontend the user can interact with and it also runs the Agent Thread as a background worker. The Main Thread is the only one with the ability to call the Rust core - where all the wallet info and functions stay. Keeping the Main and Agent thread apart makes the UI more responsive and it means the code that reads your messages never has the power to sign.
> All the major models and process's named dropped here have there own md files you can refer to, to understand them in more depth
![The Main Thread, the Agent Thread and what each one talks to](images/main-thread.svg)

## Main Thread

Main Thread runs the React UI which include the chat, settings, review cards, etc. It maintains the state of the frontend so that whenever you click a button or type something in the chat box it records it and acts accordingly that's why every button click, word typed feels so smooth.

The Main Thread has the sole authority to call the Rust Wallet Core through the invoke() function, where all the wallet info is stored in the local database and the wallet functions run.

It is also responsible for starting the Agent and Preference worker/threads when the app is booted up. It is also responsible for warming the TOR connection which we have with the ZKAPI server so there is no delay when the user runs his/hers first prompt. It also fetches the NEAR AI attestation report over TOR and verifies it(see the NEAR AI report in the networks folder to understand in more depth)

## Agent Thread

Agent Thread is a Web Worker running inside the Tauri WebView, it hosts the full agentic harness pipeline. When a prompt is entered it first runs it through the App Wrapper then three common steps after which we have two different Paths A and B which will be discussed subsequently in detail.

Path A handles almost every new request: the prompt is masked so that names, addresses and amounts become refs like <ADDR_1>, the LLM planner is called once, and then code checks every step of the plan before anything happens. Path B handles replies to a request that was waiting on the user, like "yes", "cancel" or a missing amount. The local models such as the tagger and the intent classifiers also run here, so the UI never freezes while they work.

The Agent Thread keeps the conversation's state in memory only: the session memory of earlier turns, the vault that maps refs back to the real values, the canary used to catch prompt leaks, and any pending requests or cards waiting for the user's Confirm. All of it is lost when the app reloads or a new chat starts, and it never writes to global data like contacts or settings.

Just as important is what it never does. It never signs or sends a transaction, never holds a private key and never sees the user's PIN. It is not trusted either: Rust re-checks every draft it prepares before signing, so even a compromised Agent Thread could at most propose a bad payment that the review card or Rust would stop.

## Separation and Interactions

The two threads are kept apart for two reasons. The first is speed: the agent runs local ML models for every message, and if they ran on the Main Thread the whole app would freeze until they finished. The second is security: the thread that reads untrusted text (the user's messages, web results, documents and model replies) is not the thread that can talk to the wallet, so a trick hidden in that text can't reach the keys.

The threads talk through Comlink, which turns messages between them into normal function calls. The Agent Thread cannot call Rust directly, so whenever it needs something from the wallet it asks the Main Thread, which makes the call for it. The Main Thread hands over this connection in a read-only wrapper, so the Agent Thread can call functions but can never change anything on the Main Thread's side. When the user presses stop or sends a new message, the Main Thread cancels the running turn.

## What all the Agent Worker interacts with

The Agent Worker talks to the Main Thread for everything the user does: new messages, the stop button, new chats and the Confirm or Cancel buttons on its cards.

Through the Main Thread it reaches the Rust core, which gives it the wallet's local data (accounts, contacts, transactions and schedules), the spending limit and safety settings, and the invoice of an attached document. Rust is also where it saves anything the user confirms, like a new contact or a stricter setting, and Rust checks those values again before saving.

Through Rust it reaches the Node sidecar for the work that needs a network or a larger model: Prompt Guard, the alignment judge, live balances and prices, web search, building and simulating transactions, and the call to the cloud LLM. That call goes from the sidecar over TOR to the ZKAPI server and on to NEAR AI, so only masked text ever leaves the device.

Finally, it talks directly to the Preference Worker, another background thread that picks up the user's preferences from their messages, without going through the Main Thread.

