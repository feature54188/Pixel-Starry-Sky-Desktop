import { describe, expect, it } from 'vitest'
import { EFFORTS, type EngineModel, type PhoneSources } from '@pixelsky/protocol'
import { canKeepEffort, effortOptions } from './mode'
import { effortModel, sourceModels } from './sources'

describe('source model efforts', () => {
  const astra = 'router_1/acme-cn.v2/gpt-6.3-astra'
  const other = 'gpt-6.2-astra'
  const sources: PhoneSources = {
    platform: [{ id: 'line', name: 'Line', rate: 1, models: [astra, other] }],
    platformError: null,
    providers: [
      { id: 'api', name: 'API', models: [astra] },
      { id: 'old', name: 'Old', models: [other] },
    ],
    modelEfforts: { [astra]: [...EFFORTS] },
  }

  it.each(['platform:line', 'provider:api'])('uses only the efforts reported for %s', key => {
    const ids = sourceModels(sources, key)
    const model = effortModel(sources, ids, null, astra)
    expect(effortOptions('codex', model, null).map(option => option.value)).toEqual(['', ...EFFORTS])
    expect(canKeepEffort('codex', effortModel(sources, ids, null, other), 'persistent')).toBe(false)
    const limited: PhoneSources = { ...sources, modelEfforts: { [astra]: ['high', 'ultra'] } }
    const actual = effortModel(limited, ids, null, astra)
    expect(effortOptions('codex', actual, 'persistent').map(option => option.value)).toEqual(['', 'high', 'ultra'])
    expect(effortModel({ ...sources, modelEfforts: undefined }, ids, null, astra)).toBeUndefined()
  })

  it('never borrows an unlisted model or replaces the account catalog with source levels', () => {
    const catalog: EngineModel[] = [
      { id: astra, label: astra, efforts: ['high'], defaultEffort: null, inputModalities: [], isDefault: false },
    ]
    for (const key of ['provider:old', 'platform:missing'])
      expect(effortModel(sources, sourceModels(sources, key), catalog, astra)).toBeUndefined()
    expect(effortModel(sources, sourceModels(sources, 'self'), catalog, astra)).toBe(catalog[0])
    expect(effortModel(sources, null, null, astra)).toBeUndefined()
  })
})
