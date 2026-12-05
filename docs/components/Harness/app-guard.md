# PAWS App Guard

![App Guard flow](images/app-guard.png)

## Scope

App Guard prevents a recovery phrase from being sent in a chat, and it operates at the start of each chat turn. Whilst the turn will also include its own secret check which can only detect an exact phrase, App Guard can also detect alternative variations of a phrase (including those with spelling or partial errors and disguised phrases).

## Goals

- Prevent recovery phrases being viewed by the model, chat history and preference extractor.
- Allow regular text and even lists of genuine words to be sent.
- The recovery phrase itself is never saved or logged. Only the result and the number of phrase words found in a row are recorded.

## Overview

- A message is initially sent from the chat interface to the agent worker. Firstly, a rigid search is carried out to detect an exact phrase or private key. Should either be detected, the message cannot then be sent – there is no exception to this.
- Groups of text with no spaces (such as ‘send0.1ethtobob’) are separated into words ready for searching. This allows a message entered as one joined sequence of text to be analysed.
- App Guard then carries out both a spelling and partial phrase check. The former analyses sets of 12 consecutive words to determine how many of these are phrase words or incorrectly-spelled versions of phrase words. The latter determines the greatest number of consecutive phrase words – of any length
- **Block:** if there are numerous spelling errors, 8 or more consecutive phrase words or 6 or more following a word such as ‘seed’, then a message is unable to be sent.
- **Hold:** where there is some ambiguity, for instance when there are precisely 7 phrase words, the user can press "It isn't a recovery phrase, send it"
- In both cases nothing further happens: the model is not called, the chat memory is not updated and nothing is given to the preference extractor.

## Design Choices

### Runs before everything else

- No other part of the app can process a message until it has successfully been analysed by App Guard. There is therefore a slight added time element for each message.

### Two levels instead of one

- Only messages that are highly likely to be phrases are prevented from being sent. Users judge messages in less clear situations. However, if the user sends a real phrase anyway, only masking and the later checks are left to stop it.

### Telling misspellings apart from real words

- As the spelling check draws upon an English word list, it can identify incorrect spellings such as ‘wnner’ (which is misspelt ‘winner’). However, ‘tank’ is a genuine word and so will not be considered a spelling mistake.
- Therefore, the spelling check never blocks a list of genuine words.

### Partial phrases blocked from 8 words

- Once 8 of the 12 words are known, only 4 are left, which is few enough for someone to work out by trying combinations. So 8 or more phrase words in a row are blocked.
- The trade-off in this is that any list of 8 or more phrase words is blocked too, as it can't be told apart from a real phrase.

### No "send anyway" for disguised phrases

- Regardless of whether a phrase is disguised using random characters, merged and/or spaced words, it will always be prevented. Disguising a phrase constitutes an attack method.

## Where else it runs

- The same detectors also check voice transcripts, uploaded files, web-search queries and the model's replies. They run again just before a message is sent to NEAR AI or OpenRouter.
