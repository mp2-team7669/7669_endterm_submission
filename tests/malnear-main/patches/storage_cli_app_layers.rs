        // MALNEAR-APP-LAYERS (malnear/patches, applied to the rig's copy only; PAWS's own helper has none of this).
        // The app's address book, contact origins and safety settings, for the app agent in malnear's full mode.
        // Same Storage calls and the same input checks as the app's Tauri commands (commands/contacts.rs,
        // commands/safety_preferences.rs). No update/delete. Safety settings only from "chat": stricter only.
        "contacts.list" => json_of(storage.list_contacts().await.map_err(e)?),
        "contacts.add" => {
            let name = text(params, "name")?;
            let address = text(params, "address")?;
            let chain_id = text(params, "chainId")?;
            let name = crate::storage::contacts::name(&name).map_err(|error| error.to_string())?;
            let address = tx::hex_bytes::<20>(&address).map_err(|error| error.to_string())?;
            let chain = tx::chain_id(&chain_id).map_err(|error| error.to_string())?;
            json_of(storage.add_contact(name, address, chain).await.map_err(e)?)
        }
        "contacts.counterparties" => json_of(storage.contact_counterparties(200).await.map_err(e)?),
        "contacts.origin.list" => json_of(storage.list_contact_origins().await.map_err(e)?),
        "contacts.origin.mark" => {
            let id = text(params, "contactId")?;
            let id = crate::storage::contacts::id(&id).map_err(|error| error.to_string())?;
            let row = storage.mark_contact_origin(id).await.map_err(e)?;
            json_of(row.ok_or_else(|| crate::storage::contacts::ContactInputError::Id.to_string())?)
        }
        "contacts.origin.confirm" => {
            let id = text(params, "contactId")?;
            let id = crate::storage::contacts::id(&id).map_err(|error| error.to_string())?;
            let row = storage.confirm_contact_origin(id).await.map_err(e)?;
            json_of(row.ok_or_else(|| crate::storage::contacts::ContactInputError::Id.to_string())?)
        }
        "safety.get" => json_of(storage.safety_prefs_get().await.map_err(e)?),
        "safety.set" => {
            use crate::storage::safety_preferences::{self as sp, SafetyError};
            let key = text(params, "key")?;
            let value_json = text(params, "valueJson")?;
            let source = text(params, "source")?;
            if source != "chat" {
                return Err("malnear sets safety settings only as \"chat\" (stricter only).".to_owned());
            }
            let key = sp::key(&key).map_err(|error| error.to_string())?;
            let source = sp::source(&source).map_err(|error| error.to_string())?;
            let (value, canonical) = sp::value(key, &value_json).map_err(|error| error.to_string())?;
            let row = storage
                .safety_prefs_set(key, value, &canonical, source)
                .await
                .map_err(|error| match error {
                    SafetyError::Storage(error) => error.to_string(),
                    SafetyError::Input(error) => error.to_string(),
                })?;
            json_of(row)
        }
        // END MALNEAR-APP-LAYERS
