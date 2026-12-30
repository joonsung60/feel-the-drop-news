import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export type CorrespondentCollection = {
  ingestionRunId: string
  errors: number
  inserted: number
  partial?: boolean
  recovered?: boolean
  beats: Record<string, unknown>
}

export function validateCorrespondentCollection(value: unknown, expectedId: string): CorrespondentCollection {
  const result = value as CorrespondentCollection | null
  if (!result || result.ingestionRunId !== expectedId ||
      !Number.isInteger(result.errors) || result.errors < 0 ||
      !Number.isInteger(result.inserted) || result.inserted < 0 ||
      !result.beats || typeof result.beats !== 'object') {
    throw new Error('특파원 수집 결과/실행 ID가 유효하지 않습니다.')
  }
  return result
}

// Wait for process/stdio closure before reading results or starting Suggest.
export function waitForCorrespondentProcess(
  child: ChildProcess, deadlineMs = 60 * 60_000, graceMs = 10 * 60_000,
): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    let hardTimer: ReturnType<typeof setTimeout> | undefined
    let forced = false
    const softTimer = setTimeout(() => {
      console.warn('[daily-correspondent] collection deadline: requesting partial-result cleanup')
      child.kill('SIGTERM')
      hardTimer = setTimeout(() => {
        forced = true
        console.error('[daily-correspondent] cleanup grace expired: SIGKILL')
        child.kill('SIGKILL')
      }, graceMs)
    }, deadlineMs)
    const cleanup = () => { clearTimeout(softTimer); clearTimeout(hardTimer) }
    child.once('error', (error) => { cleanup(); reject(error) })
    child.once('close', (code, signal) => {
      cleanup()
      if (code === 0 && !forced) resolvePromise()
      else reject(new Error(`특파원 crawler 실패: code=${code} signal=${signal} forced=${forced}`))
    })
  })
}

export async function collectCorrespondent(ingestionRunId: string): Promise<CorrespondentCollection> {
  const directory = await mkdtemp(join(tmpdir(), 'daily-correspondent-'))
  const resultFile = join(directory, 'result.json')
  try {
    const child = spawn(resolve('correspondent/.venv/bin/python'), [
      resolve('correspondent/crawler.py'), '--execute', '--graceful-stop',
      '--ingestion-run-id', ingestionRunId, '--result-file', resultFile,
    ], {
      stdio: 'inherit',
      env: {
        ...process.env,
        CRAWL4_AI_BASE_DIRECTORY: resolve('correspondent'),
        PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? resolve('correspondent/.playwright'),
      },
    })
    await waitForCorrespondentProcess(child)
    return validateCorrespondentCollection(JSON.parse(await readFile(resultFile, 'utf8')), ingestionRunId)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

export async function runCorrespondentStages<T>(dependencies: {
  collect: () => Promise<CorrespondentCollection>
  saveCollection: (result: CorrespondentCollection) => Promise<void>
  suggest: () => Promise<T[]>
  generate: (suggestions: T[]) => Promise<void>
  finish: () => Promise<void>
  fail: (stage: string, error: unknown) => Promise<void>
}): Promise<void> {
  let stage = 'collect'
  try {
    const collection = await dependencies.collect()
    await dependencies.saveCollection(collection)
    // Partial collection remains useful, but an entirely failed collection is not "zero news".
    if (collection.errors > 0 && collection.inserted === 0) {
      throw new Error(`특파원 수집 오류 ${collection.errors}건, 저장 0건`)
    }
    stage = 'suggest'
    const suggestions = await dependencies.suggest()
    stage = 'generation'
    await dependencies.generate(suggestions)
    stage = 'notification'
    await dependencies.finish()
  } catch (error) {
    await dependencies.fail(stage, error)
    throw error
  }
}
