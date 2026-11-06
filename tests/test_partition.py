"""Compare the dynamic program with an independent exhaustive partition oracle."""
import copy
import itertools
import unittest

from videoreplicator.partition import compile_script, default_duration, partition_shots


def shots_from_lengths(lengths):
    cursor = 0
    shots = []
    for i, length in enumerate(lengths):
        end = round(cursor + length, 6)
        shots.append(dict(start=cursor, end=end, source_start=cursor, source_end=end, description=f"Shot {i}"))
        cursor = end
    return shots


def cost(lengths, cap):
    return (len(lengths), sum(max(0, min(3, cap/2)-d)**2 for d in lengths), sum(d*d for d in lengths))


def exhaustive_cost(lengths, cap):
    options = []
    for cuts in itertools.product((False, True), repeat=len(lengths)-1):
        groups, duration = [], 0
        for i, length in enumerate(lengths):
            duration += length
            if i == len(lengths)-1 or cuts[i]:
                groups.append(duration)
                duration = 0
        if max(groups) <= cap:
            options.append(cost(groups, cap))
    return min(options)


class PartitionTest(unittest.TestCase):
    def test_exhaustive_optimality_and_integrity(self):
        # 9,837 input/cap combinations; every possible cut arrangement is enumerated.
        cases = 0
        for count in range(1, 8):
            for lengths in itertools.product((1, 2, 3), repeat=count):
                shots = shots_from_lengths(lengths)
                for cap in (3, 5, 7):
                    groups = partition_shots(shots, sum(lengths), cap)
                    actual = [sum(lengths[a:b]) for a, b in groups]
                    self.assertEqual(cost(actual, cap), exhaustive_cost(lengths, cap), (lengths, cap))
                    self.assertEqual([i for a, b in groups for i in range(a, b)], list(range(count)))
                    self.assertLessEqual(max(actual), cap)
                    self.assertEqual(sum(actual), sum(lengths))
                    cases += 1
        self.assertEqual(cases, 9837)

    def test_shot_crossing_naive_cut_is_preserved(self):
        shots = shots_from_lengths([6, 3, 6.081])
        self.assertEqual(partition_shots(shots, 15.081, 15), [(0, 2), (2, 3)])
        self.assertEqual(partition_shots(shots_from_lengths([6, 3, 6]), 15, 15), [(0, 3)])

    def test_balance_and_shortfall_priorities(self):
        self.assertEqual(partition_shots(shots_from_lengths([8, 6, 2]), 16, 15), [(0, 1), (1, 3)])
        self.assertEqual(partition_shots(shots_from_lengths([1, 9, 1, 9]), 20, 10), [(0, 2), (2, 4)])
        self.assertEqual(partition_shots(shots_from_lengths([5, 5, 5]), 15, 10), [(0, 1), (1, 3)])

    def test_exact_decimal_boundaries_and_invalid_timelines(self):
        self.assertEqual(partition_shots(shots_from_lengths([.1, .2, .3]), .6, .3), [(0, 2), (2, 3)])
        for shots, total, cap in [([], 1, 15), (shots_from_lengths([16]), 16, 15),
                                 (shots_from_lengths([1]), 2, 15), (shots_from_lengths([1]), 1, 0),
                                 (shots_from_lengths([1]), 1, 16), (shots_from_lengths([1]), 1, float('inf'))]:
            with self.assertRaises(ValueError):
                partition_shots(shots, total, cap)
        for start in (.9, 1.1):
            shots = shots_from_lengths([1, 1]); shots[1]['start'] = start
            with self.assertRaises(ValueError):
                partition_shots(shots, 2, 15)

    def test_compile_preserves_script_and_rebases_only_output_times(self):
        script = dict(target_duration=20, shots=shots_from_lengths([6, 3, 6, 5]),
                      visual_context='A scene.', overall_soundscape='Rain.', non_diegetic_music='N/A')
        original = copy.deepcopy(script)
        clips, warnings = compile_script(script, 15)
        self.assertEqual([c['duration'] for c in clips], [9, 11])
        self.assertEqual(script, original)
        rebuilt, cursor = [], 0
        for clip in clips:
            self.assertEqual(clip['context'], script['visual_context'])
            rebuilt.extend({**s, 'start': s['start']+cursor, 'end': s['end']+cursor} for s in clip['shots'])
            cursor += clip['duration']
        self.assertEqual(rebuilt, script['shots'])
        self.assertEqual(warnings, [])
        script.update(target_duration=16, shots=shots_from_lengths([15, 1]))
        self.assertEqual(len(compile_script(script, 15)[1]), 1)

    def test_round_half_up_and_minimum(self):
        for source, expected in [(15.081, 15), (14.499, 14), (14.5, 15), (15.5, 16), (.1, 1), (.5, 1), (600, 600)]:
            self.assertEqual(default_duration(source), expected)
            self.assertIs(type(default_duration(source)), int)
