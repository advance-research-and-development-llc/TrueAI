import { beforeEach, describe, expect, it } from 'vitest'
import { __resetKvStoreForTests } from './kv-store'
import { __resetLLMRuntimeConfigForTests, ensureLLMRuntimeConfigLoaded } from './config'
import {
  activateGGUFModelInRuntime,
  buildGGUFEntryFromHuggingFace,
  resolveOnDeviceProviderForGGUF,
} from './gguf-activation'
import type { HuggingFaceModel } from '@/lib/types'

describe('gguf-activation', () => {
  beforeEach(() => {
    __resetKvStoreForTests()
    __resetLLMRuntimeConfigForTests()
  })

  it('converts a HuggingFaceModel into a GGUFLibrary entry with downloadUrl preserved', () => {
    const hf: HuggingFaceModel = {
      id: 'Qwen/Qwen2.5-Coder-3B-Instruct-GGUF',
      name: 'Qwen2.5-Coder-3B-Instruct',
      author: 'Qwen',
      downloads: 1000,
      likes: 50,
      size: 2.0,
      quantization: 'Q4_K_M',
      contextLength: 8192,
      tags: ['gguf'],
      description: 'Coder model',
      downloadUrl:
        'https://huggingface.co/Qwen/Qwen2.5-Coder-3B-Instruct-GGUF/resolve/main/qwen2.5-coder-3b-instruct-q4_k_m.gguf',
    }

    const entry = buildGGUFEntryFromHuggingFace(hf)
    expect(entry.filename).toBe('qwen2.5-coder-3b-instruct-q4_k_m.gguf')
    expect(entry.path).toBe(hf.downloadUrl)
    expect(entry.quantization).toBe('Q4_K_M')
    expect(entry.contextLength).toBe(8192)
    expect(entry.size).toBe(2 * 1024 * 1024 * 1024)
  })

  it('resolves local-wasm for URL/hf: sources and local-native for device paths', () => {
    expect(resolveOnDeviceProviderForGGUF('https://huggingface.co/a/b/resolve/main/m.gguf')).toBe('local-wasm')
    expect(resolveOnDeviceProviderForGGUF('hf:Qwen/Qwen2.5:m.gguf')).toBe('local-wasm')
    expect(resolveOnDeviceProviderForGGUF('/data/user/0/app/files/models/m.gguf')).toBe('local-native')
  })

  it('activates a GGUF model in LLMRuntimeConfig', async () => {
    const res1 = await activateGGUFModelInRuntime({
      name: 'Qwen-3B',
      path: 'https://huggingface.co/Qwen/m/resolve/main/m.gguf',
      contextLength: 4096,
    })
    expect(res1).toEqual({ provider: 'local-wasm', modelName: 'Qwen-3B' })
    const cfg1 = await ensureLLMRuntimeConfigLoaded()
    expect(cfg1.provider).toBe('local-wasm')
    expect(cfg1.baseUrl).toBe('https://huggingface.co/Qwen/m/resolve/main/m.gguf')
    expect(cfg1.defaultModel).toBe('Qwen-3B')
    expect(cfg1.contextSize).toBe(4096)

    const res2 = await activateGGUFModelInRuntime({
      name: 'Local-Native',
      path: '/models/local.gguf',
      contextLength: 2048,
    })
    expect(res2).toEqual({ provider: 'local-native', modelName: 'Local-Native' })
    const cfg2 = await ensureLLMRuntimeConfigLoaded()
    expect(cfg2.provider).toBe('local-native')
    expect(cfg2.baseUrl).toBe('/models/local.gguf')

    await expect(
      activateGGUFModelInRuntime({ name: 'Empty', path: '   ', contextLength: 2048 }),
    ).rejects.toThrow(/missing a file path/)
  })
})
