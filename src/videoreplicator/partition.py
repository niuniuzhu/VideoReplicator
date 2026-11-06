"""Deterministic, whole-shot partitioning. Time arithmetic uses integer microseconds."""
from decimal import Decimal, ROUND_HALF_UP


def default_duration(value):
    # A sub-half-second source still needs the minimum permitted target: one second.
    return max(1, int(Decimal(str(value)).quantize(Decimal('1'), rounding=ROUND_HALF_UP)))


def ticks(value):
    number = Decimal(str(value)) * 1_000_000
    if not number.is_finite() or number != number.to_integral_value():
        raise ValueError('时间必须有限且最多保留六位小数')
    return int(number)


def partition_shots(shots, duration, limit):
    """Minimize (clip count, squared shortfall below 3s, sum of squared lengths).

    With fixed count and total duration, minimizing squared lengths minimizes
    variance. Additive lexicographic costs give optimal substructure. Ties keep
    the earliest predecessor, making the output deterministic. O(n²) time.
    """
    total, cap = ticks(duration), ticks(limit)
    if not shots or total <= 0 or not 0 < cap <= ticks(15):
        raise ValueError('片段上限须大于 0 且不超过 15 秒，分镜不能为空')
    boundaries = [0]
    for index, shot in enumerate(shots):
        start, end = ticks(shot['start']), ticks(shot['end'])
        if start != boundaries[-1] or end <= start:
            raise ValueError('完整分镜时间线必须从 0 开始、连续且严格递增')
        if end-start > cap:
            raise ValueError(f'镜头 {index+1}（{shot["start"]}–{shot["end"]} 秒）超过片段上限 {limit} 秒；完整分镜已保存，不能自动截断镜头')
        boundaries.append(end)
    if boundaries[-1] != total:
        raise ValueError('完整分镜必须精确覆盖目标总时长')
    # Double both sides so cap/2 stays exact even for odd microsecond caps.
    minimum_twice = min(ticks(6), cap)
    best = [(0, 0, 0)] + [None]*len(shots)
    previous = [0]*(len(shots)+1)
    for end in range(1, len(boundaries)):
        for start in range(end):
            length = boundaries[end]-boundaries[start]
            if length > cap or best[start] is None:
                continue
            old = best[start]
            cost = (old[0]+1, old[1]+max(0, minimum_twice-2*length)**2, old[2]+length**2)
            if best[end] is None or cost < best[end]:
                best[end], previous[end] = cost, start
    groups = []
    end = len(shots)
    while end:
        start = previous[end]
        groups.append((start, end))
        end = start
    return list(reversed(groups))


def compile_script(script, limit):
    groups = partition_shots(script['shots'], script['target_duration'], limit)
    clips, warnings = [], []
    for left, right in groups:
        source = script['shots'][left:right]
        origin = ticks(source[0]['start'])
        duration = (ticks(source[-1]['end'])-origin)/1_000_000
        clips.append({'duration':duration, 'context':script['visual_context'],
                      'shots':[{**s, 'start':(ticks(s['start'])-origin)/1_000_000,
                                'end':(ticks(s['end'])-origin)/1_000_000} for s in source],
                      'overall_soundscape':script['overall_soundscape'],
                      'non_diegetic_music':script['non_diegetic_music']})
        if duration < min(3, limit/2):
            warnings.append(f'片段 {len(clips)} 仅 {duration:g} 秒；为保留完整镜头和最少片段数，无法消除此短片段。')
    return clips, warnings
