(() => {
  const $ = id => document.getElementById(id);
  if (!$('treasury-bills')) return;
  const esc = value => String(value ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const money = (value, compact=false) => value == null ? '—' : compact && Math.abs(value)>=1000
    ? `$${(value/1000).toLocaleString('en-US',{maximumFractionDigits:2})}tn`
    : `$${value.toLocaleString('en-US',{maximumFractionDigits:1})}bn`;
  const dates = week => `${week.week_start} – ${week.week_end.slice(5)}`;
  const labels = {complete:'확인 완료',in_progress:'집계 중',announced:'예정 · 공고분',unannounced:'미공고',partial:'부분 집계',missing:'자료 없음'};
  let data=null, selected=null, weeks=26, requestId=0;

  function showWeek(key) {
    const week=data?.weeks.find(w=>w.week_start===key);
    if (!week) return;
    selected=key;
    for (const node of $('billChart').querySelectorAll('[data-bill-week]')) node.setAttribute('aria-pressed',String(node.dataset.billWeek===key));
    const exact=week.total_bn != null;
    const value=exact ? money(week.total_bn) : week.known_total_bn == null ? '—' : '≥ '+money(week.known_total_bn);
    const badge=week.status==='complete' ? '' : ['announced','unannounced'].includes(week.status) ? ' bill-badge-planned' : ' bill-badge-partial';
    const parts=week.series.filter(s=>s.key!=='OTHER' || s.count).map(s=>{
      const amount=s.amount_bn == null ? (s.count ? '금액 누락' : week.archive_verified ? money(0) : '미확인') : money(s.amount_bn);
      return `<div><span><i class="bill-swatch" style="background:${s.color}"></i>${esc(s.label)}</span><b>${amount}</b></div>`;
    }).join('');
    const note=week.status==='complete' ? `${week.rows.length}건 경매 · 날짜별 과거 조회 확인. 금액은 모집액 기준입니다.`
      : week.status==='unannounced' ? '공고된 경매가 없습니다. 향후 모집액을 0으로 가정하지 않습니다.'
      : week.status==='missing' ? '저장된 경매 이력이 없습니다. 이 주의 발행량을 0으로 처리하지 않습니다.'
      : `${week.rows.length}건 공고 · 확인된 결과 ${money(week.confirmed_bn)} / 결과 미확인·예정 ${money(week.announced_bn)}. 미공고·미수집 금액은 포함하지 않습니다.`;
    $('billDetail').innerHTML=`<div class="bill-detail-head"><div class="bill-detail-heading"><b>${dates(week)}</b><span class="bill-badge${badge}">${labels[week.status]}</span></div><strong>${value}</strong></div><div class="bill-breakdown">${parts}</div><p class="bill-detail-note">${note}${week.unclassified_count ? ' 만기 구분을 확인하지 못한 경매는 미분류에 표시합니다.' : ''}</p>`;
  }

  function renderChart(scrollLatest=false) {
    if (!data) return;
    const host=$('billChartScroll'), width=Math.max(host.clientWidth, data.weeks.length*22+62);
    const height=300, top=20, bottom=43, right=49, left=5, plotH=height-top-bottom, plotW=width-left-right;
    const totals=data.weeks.map(w=>w.known_total_bn ?? 0), high=Math.max(100,...totals);
    const magnitude=10**Math.floor(Math.log10(high/4));
    const step=[1,2,2.5,5,10].map(n=>n*magnitude).find(n=>n>=high/4);
    const max=Math.ceil(high/step)*step, xStep=plotW/data.weeks.length, bar=Math.min(32,xStep*.73);
    const y=n=>top+plotH-(n/max)*plotH;
    const grid=[];
    for(let v=0;v<=max;v+=step) grid.push(`<line class="bill-grid" x1="${left}" x2="${width-right}" y1="${y(v)}" y2="${y(v)}"/><text x="${width-right+10}" y="${y(v)+4}">${v.toLocaleString('en-US')}</text>`);
    const months=[];
    let previousMonth='';
    const bars=data.weeks.map((week,index)=>{
      const x=left+index*xStep+xStep/2, month=week.week_start.slice(0,7);
      if(month!==previousMonth){
        const label=new Intl.DateTimeFormat('en-US',{month:'short',timeZone:'UTC'}).format(new Date(week.week_start+'T00:00:00Z'));
        months.push(`<text class="bill-month" x="${x-bar/2}" y="${height-20}">${label}${month.endsWith('-01') || !index ? ' '+month.slice(0,4) : ''}</text>`);
        previousMonth=month;
      }
      let cumulative=0;
      const rects=[];
      for(const series of week.series){
        for(const kind of ['confirmed_bn','announced_bn']){
          const amount=series[kind];
          if(amount==null || amount<=0) continue;
          cumulative+=amount;
          rects.push(`<rect class="bill-segment${kind==='announced_bn'?' bill-segment-planned':''}" x="${x-bar/2}" y="${y(cumulative)}" width="${bar}" height="${amount/max*plotH}" fill="${series.color}"${kind==='announced_bn'?` style="stroke:${series.color}"`:''}/>`);
        }
      }
      if(week.known_total_bn==null) rects.push(`<text class="bill-unknown" text-anchor="middle" x="${x}" y="${y(0)-9}">—</text>`);
      const aria=`${dates(week)}, ${labels[week.status]}, ${week.total_bn!=null?money(week.total_bn):week.known_total_bn!=null?'확인분 '+money(week.known_total_bn):'금액 미확인'}`;
      return `<g class="bill-week" data-bill-week="${week.week_start}" role="button" tabindex="0" aria-pressed="${selected===week.week_start}" aria-label="${esc(aria)}"><title>${esc(aria)}</title><rect class="bill-hit" x="${x-xStep/2}" y="${top}" width="${xStep}" height="${plotH}" rx="3"/>${rects.join('')}</g>`;
    });
    $('billChart').innerHTML=`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="group" aria-label="만기별 단기국채 주간 경매 모집액 차트">${grid.join('')}<line class="bill-axis" x1="${left}" x2="${width-right}" y1="${y(0)}" y2="${y(0)}"/>${bars.join('')}${months.join('')}<text x="${width-right+10}" y="10">$bn</text></svg>`;
    if(scrollLatest && host.scrollWidth>host.clientWidth) host.scrollLeft=host.scrollWidth;
  }

  function render() {
    const summary=data.summary, latest=data.weeks.find(w=>w.week_start===summary.latest_complete_week);
    $('billLatest').textContent=money(summary.latest_complete_bn);
    $('billLatestDate').textContent=latest ? dates(latest) : '과거 전체 조회 확인 필요';
    const change=summary.previous_week_change_bn;
    $('billChange').textContent=change==null ? '—' : (change>0?'+':change<0?'−':'')+money(Math.abs(change));
    $('billChange').className=change==null?'':change>=0?'bill-up':'bill-down';
    $('billChangeNote').textContent=change==null?'연속된 두 주 확인 후 비교':'같은 모집액 기준 · 직전 주 대비';
    $('billPeriod').textContent=summary.period_total_bn!=null ? money(summary.period_total_bn,true)
      : summary.known_period_bn!=null ? '≥ '+money(summary.known_period_bn,true) : '—';
    $('billCoverage').textContent=`${summary.complete_weeks}/${summary.requested_weeks}주 전체 조회 확인${summary.period_total_bn==null?' · ≥ 확인분 합계':''}`;
    $('billRangeLabel').textContent=`${data.from} – ${data.through} · USD billion`;
    $('billLegend').innerHTML=data.series.filter(s=>s.key!=='OTHER' || data.weeks.some(w=>w.unclassified_count))
      .map(s=>`<span><i class="bill-swatch" style="background:${s.color}"></i>${esc(s.label)}</span>`).join('');
    const historicalGaps=data.weeks.filter(w=>['partial','missing'].includes(w.status)).length;
    $('billNotice').textContent=[historicalGaps?`${historicalGaps}개 주는 과거 이력 확인이 필요합니다. ≥는 확인된 금액만 합친 값입니다.`:'과거 날짜별 조회를 확인한 주만 확정 합계로 표시합니다.',
      '공고되지 않은 예정액은 추정하지 않습니다.',data.last_received_at?`자료 수신 ${data.last_received_at} UTC.`:'저장된 경매 이력이 없습니다.'].join(' ');
    if(!selected || !data.weeks.some(w=>w.week_start===selected)) selected=data.weeks.filter(w=>w.week_start<=data.as_of && w.rows.length).at(-1)?.week_start || data.weeks.at(-2)?.week_start;
    renderChart(true);
    showWeek(selected);
  }

  async function load() {
    const id=++requestId;
    try {
      const response=await fetch(`/api/treasury-bills?weeks=${weeks}`,{cache:'no-store',signal:AbortSignal.timeout(25000)});
      if(!response.ok) throw new Error(`HTTP ${response.status}`);
      const next=await response.json();
      if(id!==requestId) return;
      data=next;render();
    } catch(error) {
      if(id!==requestId) return;
      $('billNotice').textContent=`경매 이력 갱신 실패 · ${data?'마지막으로 불러온 값을 표시합니다.':'잠시 후 다시 확인합니다.'}`;
      if(!data) $('billChart').innerHTML='<p class="muted">경매 이력을 불러오지 못했습니다. 누락 자료는 0으로 표시하지 않습니다.</p>';
    }
  }
  for(const button of document.querySelectorAll('[data-bill-weeks]')) button.addEventListener('click',()=>{
    weeks=Number(button.dataset.billWeeks);selected=null;
    for(const b of document.querySelectorAll('[data-bill-weeks]')) b.setAttribute('aria-pressed',String(b===button));
    load();
  });
  $('billChart').addEventListener('pointerover',event=>{const bar=event.target.closest('[data-bill-week]');if(bar) showWeek(bar.dataset.billWeek);});
  $('billChart').addEventListener('focusin',event=>{const bar=event.target.closest('[data-bill-week]');if(bar) showWeek(bar.dataset.billWeek);});
  $('billChart').addEventListener('click',event=>{const bar=event.target.closest('[data-bill-week]');if(bar) showWeek(bar.dataset.billWeek);});
  $('billChart').addEventListener('keydown',event=>{
    const bar=event.target.closest('[data-bill-week]');if(!bar) return;
    const direction=event.key==='ArrowRight'?1:event.key==='ArrowLeft'?-1:0;
    if(direction){event.preventDefault();const all=[...$('billChart').querySelectorAll('[data-bill-week]')];all[all.indexOf(bar)+direction]?.focus();}
    if(event.key==='Enter' || event.key===' '){event.preventDefault();showWeek(bar.dataset.billWeek);}
  });
  new ResizeObserver(()=>renderChart(window.innerWidth<=560)).observe($('billChartScroll'));
  load();setInterval(load,300000);
})();
