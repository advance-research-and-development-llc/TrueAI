/**
 * Bridges HuggingFace GGUF downloads and the in-app GGUF Library directly into
 * TrueAI's on-device `LLMRuntimeConfig` (`local-wasm` for HTTP/HF URLs,
 * `local-native` for local filesystem `.gguf` paths).
 */

import type { GGUFModel, HuggingFaceModel } from '@/lib/types'
import { updateLLMRuntimeConfig, type LLMProvider } from './config'

/**
 * Convert a HuggingFace GGUF model discovery item into a GGUF Library record
 * carrying its real `.gguf` download URL and metadata.
 */
export function buildGGUFEntryFromHuggingFace(
  model: HuggingFaceModel,
): Omit<GGUFModel, 'id' | 'downloadedAt'> {
  const filename =
    model.downloadUrl.split('/').pop()?.trim() || `${model.name.replace(/\s+/g, '-')}.gguf`
  return {
    name: model.name,
    filename,
    path: model.downloadUrl,
    size: Math.max(0, Math.round((model.size || 0) * 1024 * 1024 * 1024)),
    quantization: model.quantization || 'GGUF',
    contextLength: model.contextLength || 4096,
    metadata: { format: 'GGUF' },
  }
}

/**
 * Determine which on-device provider handles a given GGUF path/source:
 *   - `http://`, `https://`, or `hf:` → `local-wasm` (`@wllama/wllama`)
 *   - Local device path               → `local-native` (Android JNI llama.cpp)
 */
export function resolveOnDeviceProviderForGGUF(path: string): Extract<LLMProvider, 'local-wasm' | 'local-native'> {
  const trimmed = path.trim()
  if (/^(https?:\/\/|hf:)/i.test(trimmed)) {
    return 'local-wasm'
  }
  return 'local-native'
}

/**
 * Activate a GGUF Library model in TrueAI's runtime configuration so Chat,
 * Agents, and Workflows immediately target it on-device.
 */
export async function activateGGUFModelInRuntime(
  model: Pick<GGUFModel, 'name' | 'path' | 'contextLength'>,
): Promise<{ provider: Extract<LLMProvider, 'local-wasm' | 'local-native'>; modelName: string }> {
  const path = model.path.trim()
  if (!path) {
    throw new Error('GGUF model is missing a file path or download URL')
  }
  const provider = resolveOnDeviceProviderForGGUF(path)
  await updateLLMRuntimeConfig({
    provider,
    baseUrl: path,
    defaultModel: model.name.trim() || 'local-gguf',
    ...(typeof model.contextLength === 'number' && model.contextLength > 0
      ? { contextSize: model.contextLength }
      : {}),
  })
  return { provider, modelName: model.name.trim() || 'local-gguf' }
}
