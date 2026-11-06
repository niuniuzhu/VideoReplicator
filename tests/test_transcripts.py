import unittest
from videoreplicator.transcripts import transcript_rows


class TranscriptTests(unittest.TestCase):
    def test_words_to_sentences_preserves_original(self):
        raw={'output':{'sentence':{'words':[
            {'begin_time':1200,'end_time':2200,'text':'Hello','punctuation':'.','fixed':True},
            {'begin_time':4000,'end_time':4700,'text':'Bye','punctuation':'!','fixed':True}]}}}
        rows=transcript_rows(raw,'Hello. Bye!',5)
        self.assertEqual([(r['start'],r['end']) for r in rows],[(1.2,2.2),(4,4.7)])
        self.assertEqual(''.join(r['text'] for r in rows),'Hello. Bye!')
        self.assertTrue(all(r['timing']=='asr_sentence' for r in rows))
        raw['output']['sentence']['words'][0]['fixed']=False
        self.assertEqual(transcript_rows(raw,'Hello. Bye!',5)[0]['timing'],'whole_audio')

    def test_missing_partial_and_invalid_times_are_not_invented(self):
        for raw in ({}, {'output':{'sentence':{'begin_time':1000,'end_time':2000,'text':'last'}}},
                    {'segments':[{'start':-1,'end':2,'text':'full text'}]},
                    {'segments':[{'start':1,'end':99,'text':'full text'}]},
                    {'segments':[{'start':float('nan'),'end':2,'text':'full text'}]}):
            self.assertEqual(transcript_rows(raw,'full text',5),[{'start':0,'end':5,'text':'full text','timing':'whole_audio'}])

    def test_native_sentences_and_seconds_segments(self):
        raw={'output':{'sentences':[{'begin_time':500,'end_time':900,'text':'你好。'},
                                    {'begin_time':1200,'end_time':1900,'text':'再见！'}]}}
        self.assertEqual([r['start'] for r in transcript_rows(raw,'你好。再见！',2)],[.5,1.2])
        self.assertEqual(transcript_rows({'segments':[{'start':.5,'end':1.5,'text':'Hello'}]},'Hello',2)[0]['end'],1.5)
