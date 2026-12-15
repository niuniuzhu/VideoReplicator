"""Catalogue lifecycle tests use only temporary projects and locally generated pictures."""
import base64
import hashlib
import io
import json
from pathlib import Path
import tempfile
import unittest

from fastapi.testclient import TestClient
from PIL import Image

from videoreplicator.config import initialize
from videoreplicator.web import create_app


class CatalogTests(unittest.TestCase):
    def setUp(self):
        tmp=self.enterContext(tempfile.TemporaryDirectory())
        self.app=create_app(initialize(Path(tmp)/"config.toml"),start_worker=False)
        self.store=self.app.state.service.store
        self.client=TestClient(self.app,headers={"X-VideoReplicator":"1"})
        stream=io.BytesIO()
        Image.new("RGB",(20,15),"green").save(stream,"PNG")
        self.data=stream.getvalue()
        self.body={"name":"测试场景","data":"data:image/png;base64,"+base64.b64encode(self.data).decode()}

    def test_song_is_a_file_served_in_ranges_and_pruned_with_its_record(self):
        from videoreplicator.mv_records import delete_record
        song=bytes(range(256))*40
        with self.store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            db.execute("INSERT INTO mv_records VALUES ('mv_song','歌','t',1)")
            key=self.store.save_mv_media(db,"mv_song","audio/mpeg",song,"歌.mp3")
            row=db.execute("SELECT content,path FROM mv_media JOIN mv_media_files USING(record_id,digest)").fetchone()
        self.assertEqual((row["content"],row["path"]),(b"",key+".mp3"))
        url="/api/mv/records/mv_song/media/"+key
        whole=self.client.get(url)
        self.assertEqual(whole.content,song)
        part=self.client.get(url,headers={"Range":"bytes=100-199"})
        self.assertEqual((part.status_code,part.content),(206,song[100:200]))
        self.assertEqual(self.client.get(url,headers={"If-None-Match":f'"{key}"'}).status_code,304)
        delete_record(self.store,"mv_song")
        self.assertFalse((self.store.root/"media"/(key+".mp3")).exists())

    def test_song_stored_in_the_database_still_plays_in_ranges(self):
        song=bytes(range(256))*4
        with self.store.connect() as db:
            db.execute("INSERT INTO mv_records VALUES ('mv_old','旧歌','t',1)")
            db.execute("INSERT INTO mv_media(record_id,digest,mime,content) VALUES ('mv_old','d','audio/mpeg',?)",(song,))
        part=self.client.get("/api/mv/records/mv_old/media/d",headers={"Range":"bytes=-10"})
        self.assertEqual((part.status_code,part.content,part.headers["content-range"]),(206,song[-10:],"bytes 1014-1023/1024"))
        self.assertEqual(self.client.get("/api/mv/records/mv_old/media/d").content,song)

    def test_legacy_dedup_delete_and_no_resurrection(self):
        store=self.store
        parent=store.save("analysis",{})
        story=store.save("story",{"result":{"title":"测试故事","assets":[{"kind":"character","name":"主角"}]}},parent["id"])
        original=store.root/"jobs"/"sample"/"asset.png"
        original.parent.mkdir(parents=True);original.write_bytes(self.data)
        asset=store.save("asset",{"name":"角色", "path":store.relative(original),"asset_index":0},story["id"])
        digest=hashlib.sha256(self.data).hexdigest()
        with store.connect() as db:
            db.execute("INSERT INTO mv_records VALUES ('mv_test','测试 MV','t',1)")
            db.execute("INSERT INTO mv_media(record_id,digest,mime,content) VALUES ('mv_test',?,'image/png',?)",(digest,self.data))
            ref={"url":"/api/mv/records/mv_test/media/"+digest,"name":"主角"}
            db.execute("INSERT INTO mv_versions VALUES ('mv_test',1,'t',?)",(json.dumps({"images":[ref]}),))
        page=self.client.get("/api/catalog").json()
        self.assertEqual((page["total"],page["issues"]),(1,[]))
        aid=page["items"][0]["id"]
        self.assertEqual(self.client.post("/api/catalog",json=self.body).json()["id"],aid)
        use=self.client.post(f"/api/catalog/stories/{story['id']}/0",json=[aid])
        self.assertEqual(use.status_code,200,use.text)
        selected=use.json()["selected"][0]
        self.assertIn("测试 MV · MV V1",self.client.get("/api/catalog/"+aid).json()["locations"])
        self.assertEqual(self.client.delete("/api/catalog/"+aid).status_code,200)
        self.assertFalse(original.exists())
        for path in ("/api/mv2/assets/"+aid,ref["url"],f"/api/assets/{asset['id']}/image",f"/api/assets/{selected}/image"):
            self.assertIn(self.client.get(path).status_code,(400,404))
        self.assertEqual(self.client.get("/api/catalog").json()["total"],0)
        self.assertEqual(store.get(story["id"])["selected_images"]["0"],selected)
        second=self.client.post("/api/catalog",json=self.body).json()["id"]
        self.assertNotEqual(second,aid)
        self.assertEqual(self.client.get("/api/catalog/"+aid+"/image").status_code,404)
        with store.connect() as db:
            new_key=store.save_mv_media(db,"mv_test","image/png",self.data,"重新上传")
        self.assertNotEqual(new_key,digest)
        self.assertEqual(self.client.get(ref["url"]).status_code,404)
        self.client.delete("/api/catalog/"+aid)
        self.assertEqual(self.client.get("/api/mv/records/mv_test/media/"+new_key).content,self.data)

    def test_unnamed_legacy_media_scans_snapshots_once(self):
        digest = hashlib.sha256(self.data).hexdigest()
        with self.store.connect() as db:
            for owner in ("first", "second"):
                db.execute("INSERT INTO mv_records VALUES (?,?, 't',1)", (owner, owner))
                db.execute("INSERT INTO mv_versions VALUES (?,1,'t','{}')", (owner,))
                db.execute("INSERT INTO mv_media(record_id,digest,mime,content) VALUES (?,?,'image/png',?)", (owner, digest, self.data))
            queries = []
            db.set_trace_callback(queries.append)
            problems = []
            self.store.catalog._sync_mv_media(db, problems)
            self.store.catalog._sync_mv_media(db, problems)
            self.assertEqual(problems, [])
            self.assertEqual(queries.count("SELECT snapshot FROM mv_versions"), 1)
            self.assertEqual(db.execute("SELECT count(*) FROM picture_sources").fetchone()[0], 2)
            self.assertEqual(db.execute("SELECT name FROM pictures").fetchone()[0], "参考图 " + digest[:8])

    def test_integrity_checks_and_recovery(self):
        client=self.client
        bad={**self.body,"data":"data:image/png;base64,YmFk"}
        self.assertEqual(client.post("/api/catalog",json=bad).status_code,400)
        aid=client.post("/api/catalog",json=self.body).json()["id"]
        project=client.post("/api/mv2/projects",json={"name":"测试"}).json()
        slots="/api/mv2/projects/"+project["id"]+"/slots"
        client.post(slots,json={"name":"场景"})
        self.assertEqual(client.post(slots+"/1",json={"asset":aid}).status_code,200)
        file=self.store.catalog.folder/aid
        file.write_bytes(self.data[:-4])
        self.assertTrue(client.get("/api/catalog").json()["items"][0]["missing"])
        self.assertTrue(client.get("/api/catalog/"+aid).json()["missing"])
        for suffix in ("/image","/thumbnail","/image?download=true"):
            self.assertEqual(client.get("/api/catalog/"+aid+suffix).status_code,400)
        self.assertEqual(client.patch("/api/catalog/"+aid,json={"name":"改名"}).status_code,400)
        self.assertEqual(client.post(slots+"/1",json={"asset":aid}).status_code,400)
        file.unlink()
        self.assertTrue(client.get("/api/mv2/projects/"+project["id"]).json()["slots"][0]["asset"]["missing"])
        self.assertEqual(client.delete("/api/catalog/"+aid).status_code,200)
