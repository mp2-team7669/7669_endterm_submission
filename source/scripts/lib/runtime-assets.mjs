// Where each exported intent-runtime file goes in the backend (used by sync-assets and unpack-runtime).
// encoder.onnx is large and goes through Git LFS (.gitattributes: *.onnx).
export const RUNTIME_ASSETS = {
  "encoder.onnx": "backend/assets/models/",
  "tokenizer.json": "backend/assets/models/",
  "tokenizer_config.json": "backend/assets/models/",
  "encoder.json": "backend/assets/config/",
  "heads.json": "backend/assets/config/",
  "lexical.json": "backend/assets/config/",
  "decision_config.json": "backend/assets/config/",
};
