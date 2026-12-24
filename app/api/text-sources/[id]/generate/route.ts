import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin as supabase } from '@/lib/supabase-admin'

export async function POST(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  if (!id) {
    return NextResponse.json({ error: 'id가 필요합니다.' }, { status: 400 })
  }
  const { data: source, error: sourceError } = await supabase.from('text_sources').select('press_metadata').eq('id', id).maybeSingle()
  if (sourceError) return NextResponse.json({ error: '소스 조회 실패' }, { status: 500 })
  if (source?.press_metadata) return NextResponse.json({ error: '보도자료는 Gmail 수집 작업에서 처리합니다.' }, { status: 409 })

  const { data, error } = await supabase
    .from('job_queue')
    .insert({
      job_type: 'generate_from_text_source',
      payload: { textSourceId: id },
      status: 'pending',
    })
    .select('id')
    .single()

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ jobId: data.id, status: 'pending' })
}
