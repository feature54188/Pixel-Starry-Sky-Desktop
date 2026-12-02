import { expect, it, vi } from 'vitest'
import type { SessionRecord } from '@pixelsky/protocol'
import { codexLaunchConfig } from '../src/codex/session'

const base = { id: 's1', engine: 'codex', cwd: '.', projectId: 'p1', model: 'gpt-6.2-sol' }
const env = { PIXELSKY_CODEX_BASE_URL: 'http://127.0.0.1:1/v1', PIXELSKY_CODEX_TOKEN: 't' }

it('自己登录的 Codex：审核目标是 ChatGPT 授权时自带 auto_review 直接换模型', async () => {
  const record = base as unknown as SessionRecord
  const { args } = await codexLaunchConfig(
    record,
    {},
    { maxRetries: null },
    { autoReviewModel: 'old', reviewPlan: () => ({ kind: 'native', model: 'gpt-5.5-mini' }) },
    false,
  )
  expect(args).toContain('auto_review_model_override="gpt-5.5-mini"')
  expect(args).not.toContain('auto_review_model_override="old"')
})

it('经网关的 Codex：模型目录里的审核模型写成占位名，由网关按目标转发', async () => {
  const record = { ...base, platform: { account: 'a', groupId: '7' } } as unknown as SessionRecord
  const modelCatalog = vi.fn().mockResolvedValue('catalog.json')
  const { args } = await codexLaunchConfig(
    record,
    env,
    { maxRetries: null },
    { modelCatalog, reviewPlan: () => ({ kind: 'native', model: 'pixelsky-auto-review' }) },
    false,
  )
  expect(modelCatalog.mock.calls[0][3]).toMatchObject({ reviewModel: 'pixelsky-auto-review' })
  expect(args).toContain('model_catalog_json="catalog.json"')
})
