"""Regression tests for fixed narrator bug reports: one test per issue, named after it.

Run with `npm run test:bugs` (or `python3 -m unittest tools/narrator/test_regressions.py`).
Needs only numpy: the audio is made up here, no audiobook or Whisper model is loaded.
See test/regressions/README.md for how to add a test with each bug fix.
"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
import narrator  # noqa: E402

SR = narrator.SR


class FakeAudio(narrator.Audio):
    """An Audio built from levels per 10 ms frame instead of an audiobook file on disk."""

    def __init__(self, levels: list[float]):
        rng = np.random.default_rng(1)
        frame = SR // 100
        x = np.concatenate([rng.uniform(-1, 1, frame) * lvl * np.sqrt(3) for lvl in levels])
        self.pcm = np.round(x * 32767).astype(np.int16)
        self.duration = len(self.pcm) / SR


def frames(*runs: tuple[float, float]) -> list[float]:
    """(seconds, level) runs -> one level per 10 ms frame."""
    out: list[float] = []
    for secs, level in runs:
        out += [level] * int(round(secs * 100))
    return out


class TestKnowingClippedEarly(unittest.TestCase):
    """"knowing" played as "knowin": the clip's end landed inside the word.

    valley() smoothed the frame levels with zero padding, so in running speech (no real
    silence between words) the first frame of its search window looked quietest.
    """

    def test_cut_lands_on_the_dip_between_words_not_inside_the_word(self):
        # "knowing" sounds until 1.08 s, a shallow dip (running speech), then the next word.
        audio = FakeAudio(frames((0.5, 0.0), (0.58, 0.3), (0.03, 0.24), (0.5, 0.3)))
        e = 1.0  # where the aligner ended the word, a little early
        cut = narrator.valley(audio, e - 0.05, e + 0.15)
        self.assertGreaterEqual(cut, 1.07, f"cut at {cut:.2f} s is inside the word")
        self.assertLessEqual(cut, 1.12)


class TestMeClippedBeforePause(unittest.TestCase):
    """"me?" played as "m": the aligner ended a drawn-out word early before a pause."""

    def test_clip_follows_the_sound_until_it_dies_away(self):
        # "me" is aligned 1.0-1.15 s, but its vowel sounds (fading) until about 1.45 s,
        # then a pause of a second before the next word.
        fade = [(0.01, 0.3 * 0.9**k) for k in range(30)]
        audio = FakeAudio(frames((1.0, 0.0), (0.15, 0.3), *fade, (1.0, 0.0), (0.3, 0.3)))
        s, e = 1.0, 1.15
        _, end = narrator.word_bounds(audio, s, e, 0.5, 2.45)
        self.assertGreaterEqual(end, 1.4, f"clip ends at {end:.2f} s, the vowel is still sounding")


class TestAspirinRanIntoAfter(unittest.TestCase):
    """"aspirin" played as "aspenap": the clip ran on into the next word ("aspirin af-").

    The narrator says "aspirin after" with no pause. Looking for the quiet moment between
    the words, the cut found the f of "after" (quieter than the voiced n-a join) and ended
    there, inside the next word.
    """

    def test_clip_ends_before_a_next_word_that_follows_with_no_pause(self):
        # "aspirin" aligned 1.0-1.30 s, voicing runs straight on into "after" (aligned from
        # 1.36 s), whose f is a quiet stretch at 1.40-1.45 s.
        audio = FakeAudio(frames((1.0, 0.0), (0.40, 0.3), (0.05, 0.02), (0.4, 0.3)))
        s, e, next_s, next_e = 1.0, 1.30, 1.36, 1.60
        _, end = narrator.word_bounds(audio, s, e, 0.5, (next_s + next_e) / 2, 1.0, next_s - e)
        self.assertLessEqual(end, next_s, f"clip ends at {end:.2f} s, inside the next word")
        self.assertGreaterEqual(end, e, "clip cut before the word's own end")

    def test_a_pause_after_the_word_still_finds_the_quiet_between(self):
        # The same word with a real pause after it: the cut still follows the sound down.
        audio = FakeAudio(frames((1.0, 0.0), (0.38, 0.3), (0.3, 0.0), (0.4, 0.3)))
        _, end = narrator.word_bounds(audio, 1.0, 1.30, 0.5, 1.85, 1.0, 0.38)
        self.assertGreaterEqual(end, 1.36, f"clip ends at {end:.2f} s, the word is still sounding")


class TestSanityPlayedAnity(unittest.TestCase):
    """"sanity" played as "anity": the clip started after the word's first sound.

    The aligner put the start of "sanity" inside its hissed s ("someone's sanity", the two s's
    run together). Looking back for the quiet moment before the word, the cut took the latest
    of two equally quiet dips: the one between the s and the vowel, inside the word.
    """

    # The word before ends at 1.00 s; a dip; the s hisses 1.03-1.10 s; a dip as quiet as the
    # first; the vowel from 1.13 s. The aligner starts the word at 1.07 s, mid-s.
    LEVELS = frames((0.5, 0.0), (0.5, 0.3), (0.03, 0.02), (0.07, 0.08), (0.03, 0.02), (0.4, 0.3), (0.5, 0.0))
    S, E = 1.07, 1.53

    def test_run_on_clip_starts_no_later_than_the_aligned_start(self):
        audio = FakeAudio(self.LEVELS)
        start, _ = narrator.word_bounds(audio, self.S, self.E, 0.75, 2.2, 0.04, 1.0)
        self.assertLessEqual(start, self.S - 0.03, f"clip starts at {start:.3f} s, inside the s")

    def test_after_a_pause_the_clip_takes_the_whole_s(self):
        audio = FakeAudio(self.LEVELS)
        start, _ = narrator.word_bounds(audio, self.S, self.E, 0.75, 2.2, 0.4, 1.0)
        self.assertLessEqual(start, 1.03, f"clip starts at {start:.3f} s, after the s began")
        self.assertGreaterEqual(start, 0.99, "clip starts inside the word before")


class TestWanderersPlayedWandered(unittest.TestCase):
    """tapping WANDERERS played "wandered": the name speller turned heard words into the name."""

    def test_heard_real_word_is_not_turned_into_a_name(self):
        words = [{"w": "wandered", "s": 0.0, "e": 0.4, "p": 0.9}]
        narrator.fix_names(words, book_vocab={"wanderers"}, names=["wanderers"], english={"wandered"})
        self.assertEqual(words[0]["w"], "wandered")

    def test_names_singular_is_not_turned_into_the_plural(self):
        words = [{"w": "wanderer", "s": 0.0, "e": 0.4, "p": 0.9}]
        narrator.fix_names(words, book_vocab={"wanderers"}, names=["wanderers"], english=set())
        self.assertEqual(words[0]["w"], "wanderer")

    def test_misspelt_name_is_still_fixed(self):
        words = [{"w": "Maribell", "s": 0.0, "e": 0.4, "p": 0.9}]
        narrator.fix_names(words, book_vocab={"maribel"}, names=["maribel"], english=set())
        self.assertEqual(words[0]["w"], "maribel")


def heard(text: str) -> list[dict]:
    """A transcript: one heard word every half second."""
    return [{"w": w, "s": i * 0.5, "e": i * 0.5 + 0.4, "p": 0.9} for i, w in enumerate(text.split())]


class TestMadeUpWordsSpelledDifferently(unittest.TestCase):
    """Coined words ("sparkadon", "faylin", "glimmerite", "HYPERDASH") that Whisper
    transcribes slightly differently in lowercase ("sparkdon", "faylen", "glimmerit",
    "hyper dash") should still match the book's spelling instead of falling back to
    the computer voice.
    """

    TRANSCRIPT = heard(
        "The sparkdon roared. A sparkdon is rare, and the sparkdon knew it. An faylen city, the faylen way, an faylen crown. "
        "It was a glimmerit stone, truly glimmerit. She took the hyper dash and they wandered. He wandered again."
    )
    BOOK = {"sparkadon", "faylin", "glimmerite", "hyperdash", "wanderers", "the", "roared", "city", "stone"}

    def test_the_books_spelling_is_found_for_each_heard_word(self):
        found = narrator.heard_names(self.TRANSCRIPT, self.BOOK)
        for word in ("sparkadon", "faylin", "glimmerite", "hyperdash"):
            self.assertIn(word, found)

    def test_heard_words_become_the_books_words(self):
        words = [dict(w) for w in self.TRANSCRIPT]
        narrator.fix_names(words, self.BOOK, narrator.heard_names(words, self.BOOK))
        said = [narrator.norm(w["w"]) for w in words]
        self.assertEqual(said.count("sparkadon"), 3)
        self.assertEqual(said.count("faylin"), 3)
        self.assertEqual(said.count("glimmerite"), 2)
        self.assertEqual(said.count("hyperdash"), 1)

    def test_a_real_word_heard_is_not_a_spelling_of_a_made_up_one(self):
        # Again: "wandered" is what the narrator said, not the name WANDERERS.
        self.assertNotIn("wanderers", narrator.heard_names(self.TRANSCRIPT, self.BOOK))
        words = [dict(w) for w in self.TRANSCRIPT]
        narrator.fix_names(words, self.BOOK, narrator.heard_names(words, self.BOOK))
        self.assertEqual([narrator.norm(w["w"]) for w in words].count("wandered"), 2)


class TestTheirNeverHeardAsTheir(unittest.TestCase):
    """"their" "SUITE": the narrator's clip for the word was never checked.

    Each take of a word is played to Whisper on its own and kept when it hears just that word.
    A clip can't say how it is spelled: for every clean take of "their" (said 177 times) Whisper
    wrote "There.", and "sweet" for "suite". So no take ever passed, and the clip a tap played was
    simply the best-ranked one, unchecked and untrimmed. So too for "by", "know", "hear", "whole"
    and some forty other words of one book.
    """

    def test_a_take_heard_as_a_word_that_sounds_the_same_is_the_word(self):
        self.assertTrue(narrator.Judge.same("their", "There."))
        self.assertTrue(narrator.Judge.same("their", "they're"))
        self.assertTrue(narrator.Judge.same("suite", "Sweet"))
        self.assertTrue(narrator.Judge.same("know", "No."))

    def test_other_words_and_extra_words_still_fail(self):
        self.assertFalse(narrator.Judge.same("their", "The"))
        self.assertFalse(narrator.Judge.same("their", "There are"))
        self.assertFalse(narrator.Judge.same("their", "their self"))
        self.assertFalse(narrator.Judge.same("suite", "suit"))
        self.assertTrue(narrator.Judge.same("their", "Their."))


class TestBritishSpellingHeardAsAmerican(unittest.TestCase):
    """British spelling ("Co-Traveller"): "the narrator never says this word".

    Whisper writes the narrator's "Traveller" as "traveler". The pronunciation list has only the
    American "traveler", so the British spelling was said no way at all and no take was ever heard
    as the word; and a hyphened word was only matched whole.
    """

    def test_a_british_spelling_sounds_like_the_american_one(self):
        self.assertEqual(narrator.american("traveller"), "traveler")
        self.assertEqual(narrator.american("colour"), "color")
        self.assertTrue(narrator.homophones("traveller", "traveler"))
        self.assertTrue(narrator.Judge.same("Traveller", "traveler"))

    def test_a_hyphened_word_is_heard_part_by_part(self):
        self.assertTrue(narrator.Judge.same("Co-Traveller", "Co-traveler."))
        self.assertFalse(narrator.Judge.same("Co-Traveller", "Co-travel"))
        self.assertFalse(narrator.Judge.same("Co-Traveller", "traveler"))

    def test_words_the_list_has_keep_their_own_sound(self):
        self.assertFalse(narrator.homophones("hour", "or"))
        self.assertFalse(narrator.homophones("rise", "rize"))


class TestNoCleanTakeAmongTheFirstFour(unittest.TestCase):
    """"WHIRLPOOL" "SWORDS": the word list clip ran into its neighbours.

    Whisper listened to the four best-ranked takes of a word and no further. When none of the
    four was heard as just the word, one of them played anyway, however many more takes there were.
    """

    class Verdicts:
        """Stands in for JudgeCache: says which takes are heard as just the word, and counts the listens."""

        def __init__(self, clean: set[int]):
            self.clean = clean
            self.listened: list[int] = []

        def accepts(self, judge, audio, word, c, trim, name) -> bool:
            self.listened.append(int(c.s))
            return int(c.s) in self.clean

    @staticmethod
    def takes(n: int) -> list:
        return [narrator.Instance("their", float(i), i + 0.2, 0.9, 0.1, 0.1) for i in range(n)]

    def test_listening_goes_on_until_a_take_is_heard_as_just_the_word(self):
        verdicts = self.Verdicts(clean={6})
        good, clean = narrator.judge_word(None, None, "their", False, self.takes(12), verdicts)
        self.assertEqual(clean, 1)
        self.assertEqual(good[0], (6, 0.0), "the clean take is the one a tap plays")
        self.assertNotIn(7, verdicts.listened, "listening stops once a clean take is found")

    def test_a_word_with_a_clean_take_among_the_first_four_is_not_listened_to_further(self):
        verdicts = self.Verdicts(clean={1})
        good, clean = narrator.judge_word(None, None, "their", False, self.takes(12), verdicts)
        self.assertEqual((good[0], clean), ((1, 0.0), 1))
        self.assertEqual(max(verdicts.listened), narrator.JUDGE_TRIES - 1)

    def test_a_word_with_no_clean_take_still_gets_its_best_ranked_clip(self):
        good, clean = narrator.judge_word(None, None, "their", False, self.takes(12), self.Verdicts(clean=set()))
        self.assertEqual(clean, 0)
        self.assertEqual([i for i, _ in good], [0, 1, 2])


class RedoMeasuresNoTakeTwice(unittest.TestCase):
    """A Redo cuts and ranks the same takes of the same audiobook: the recognizer and the pitch tracker
    ran again on up to twelve takes of every word. Kept in scored.json, and the ranking is the same."""

    def setUp(self):
        self.audio = FakeAudio(frames(*[(0.3, 0.001), (0.2, 0.2)] * 20))
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.work = Path(tmp.name)
        self.listened: list[bytes] = []
        self.pitched = 0

        def similarity(x, word):
            self.listened.append(x.tobytes())
            return (int(abs(float(x.sum())) * 1e6) % 97) / 97 + 1 / 3

        def pitch(x):
            self.pitched += 1
            return 100 + len(x) / 7

        self.enter(mock.patch.object(narrator, "recognizer", lambda: mock.Mock(similarity=similarity)))
        self.enter(mock.patch.object(narrator, "median_f0", pitch))

    def enter(self, patch) -> None:
        patch.start()
        self.addCleanup(patch.stop)

    def rank(self, cache, shift: float = 0.0):
        takes = [narrator.Instance("their", 0.3 + i / 2 + shift, 0.5 + i / 2, 0.9 - i / 100, 0.3, 0.3, False, 0.15 + i / 2, 0.65 + i / 2) for i in range(18)]
        return [(c.s, c.score, c.f0, c.heard, c.feats) for c in narrator.score_instances(self.audio, takes, 120.0, cache=cache)]

    def test_the_second_ranking_is_the_same_and_listens_to_nothing(self):
        plain = self.rank(None)
        first = narrator.ScoreCache(self.work / "scored.json")
        self.assertEqual(self.rank(first), plain)
        first.save()
        self.assertEqual((len(self.listened), self.pitched), (24, 24))
        again = narrator.ScoreCache(self.work / "scored.json")
        self.assertEqual(self.rank(again), plain, "read back from disk, to the last digit")
        self.assertEqual((len(self.listened), self.pitched), (24, 24))

    def test_a_take_cut_elsewhere_is_measured_again(self):
        cache = narrator.ScoreCache(None)
        self.rank(cache)
        self.assertEqual(self.rank(cache, shift=0.01), self.rank(None, shift=0.01))
        self.assertEqual(len(self.listened), 36)

    def test_another_recording_in_the_same_folder_is_measured_again(self):
        first = narrator.ScoreCache(self.work / "scored.json", samples=1000)
        self.rank(first)
        first.save()
        self.rank(narrator.ScoreCache(self.work / "scored.json", samples=1001))
        self.assertEqual(len(self.listened), 24)


if __name__ == "__main__":
    unittest.main()
