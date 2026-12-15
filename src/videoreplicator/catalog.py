"""Shared image catalogue. Source identifiers survive deletion as tombstones."""
import hashlib
import io
import json
import os
from uuid import UUID, uuid4

from fastapi import APIRouter, Query
from fastapi.responses import Response
from PIL import Image
from pydantic import BaseModel, Field

from .mv2_projects import cut_label
from .storage import now, read_json
from .mv_records import uploaded_frame
from .config import current as current_config


def inspect_image(data, mime):
    try:
        with Image.open(io.BytesIO(data), formats=("PNG", "JPEG", "WEBP")) as image:
            if Image.MIME[image.format] != mime:
                raise ValueError("图片格式与文件内容不一致")
            image.verify()
        with Image.open(io.BytesIO(data)) as image:
            image.load()
            return image.size
    except (OSError, SyntaxError, Image.DecompressionBombError) as exc:
        raise ValueError("缺失资产：图片损坏或无法解码") from exc


def snapshot_image_names(db):
    names = {}

    def remember(obj):
        if isinstance(obj, dict):
            if isinstance(obj.get("url"), str) and obj.get("name"):
                names[obj["url"]] = obj["name"]
            for value in obj.values():
                remember(value)
        elif isinstance(obj, list):
            for value in obj:
                remember(value)

    for row in db.execute("SELECT snapshot FROM mv_versions"):
        remember(json.loads(row[0]))
    return names


class Title(BaseModel):
    name: str = Field(min_length=1, max_length=255)


class Upload(Title):
    data: str


class Catalog:
    def __init__(self, store):
        self.store = store
        self.folder = store.root / "mv2" / "assets"
        with store.connect() as db:
            db.executescript("""
                CREATE TABLE IF NOT EXISTS pictures(id TEXT PRIMARY KEY,digest TEXT NOT NULL,name TEXT NOT NULL,
                    mime TEXT,width INTEGER,height INTEGER,created TEXT,deleted INTEGER DEFAULT 0);
                CREATE UNIQUE INDEX IF NOT EXISTS live_picture ON pictures(digest) WHERE deleted=0;
                CREATE TABLE IF NOT EXISTS picture_sources(source TEXT PRIMARY KEY,picture TEXT NOT NULL,
                    project TEXT,kind TEXT,path TEXT,FOREIGN KEY(picture) REFERENCES pictures(id));
                CREATE INDEX IF NOT EXISTS picture_source_id ON picture_sources(picture);
            """)

    def add(self, db, source, project, kind, name, mime, data, stamp, path="", aid=None):
        width, height = inspect_image(data, mime)
        digest = hashlib.sha256(data).hexdigest()
        row = db.execute("SELECT id FROM pictures WHERE digest=? AND deleted=0", (digest,)).fetchone()
        if row:
            aid = row[0]
            self.bytes(db, aid)
        else:
            aid = aid or uuid4().hex
            self.folder.mkdir(parents=True, exist_ok=True)
            target = self.folder / aid
            if not target.exists():
                temp = self.folder / (uuid4().hex + ".tmp")
                temp.write_bytes(data)
                os.replace(temp, target)
            db.execute("INSERT INTO pictures VALUES (?,?,?,?,?,?,?,0)",
                       (aid,digest,name,mime,width,height,stamp))
        db.execute("INSERT INTO picture_sources VALUES(?,?,?,?,?)", (source,aid,project,kind,path))
        return aid

    def bytes(self, db, key):
        row = db.execute("""SELECT p.* FROM pictures p WHERE deleted=0 AND
            (id=? OR id=(SELECT picture FROM picture_sources WHERE source=?))""", (key,key)).fetchone()
        if not row:
            raise KeyError("缺失资产：图片已删除或不存在")
        try:
            data = (self.folder / row["id"]).read_bytes()
        except FileNotFoundError as exc:
            raise ValueError("缺失资产：" + row["name"]) from exc
        if hashlib.sha256(data).hexdigest() != row["digest"]:
            raise ValueError("缺失资产：图片内容已改变 · " + row["name"])
        return dict(row), data

    def _pending(self, db):
        """Whether any picture is still to be imported (a failed one stays pending and is tried again).
        Read-only, so listing the catalog takes the write lock only when there is something to add."""
        seen = {r[0] for r in db.execute("SELECT source FROM picture_sources")}
        return (any(path.stem not in seen for path in self.folder.glob("*.json"))
                or db.execute("""SELECT 1 FROM mv_media m JOIN mv_records r ON r.id=m.record_id
                    WHERE m.mime LIKE 'image/%' AND NOT EXISTS(SELECT 1 FROM picture_sources
                    WHERE source='/api/mv/records/'||m.record_id||'/media/'||m.digest) LIMIT 1""").fetchone()
                or db.execute("""SELECT 1 FROM records WHERE kind='asset'
                    AND NOT EXISTS(SELECT 1 FROM picture_sources WHERE source=records.id) LIMIT 1""").fetchone())

    def sync(self):
        problems = []
        with self.store.connect() as db:
            if not self._pending(db):
                return problems
            db.execute("BEGIN IMMEDIATE")
            self._sync_project_images(db, problems)
            self._sync_mv_media(db, problems)
            self._sync_story_assets(db, problems)
        return problems

    def _sync_project_images(self, db, problems):
        seen = {r[0] for r in db.execute("SELECT source FROM picture_sources")}
        for path in self.folder.glob("*.json"):
            if path.stem in seen:
                continue
            try:
                meta = read_json(path)
                aid = UUID(meta["id"]).hex
                origin = self.folder / aid
                self.add(db, aid, meta["project"],meta["source"],meta["name"],meta["mime"],
                         origin.read_bytes(),meta["created"],self.store.relative(origin),aid)
            except (OSError,ValueError,KeyError) as exc:
                problems.append(f"{path.stem} · {exc}")

    def _sync_mv_media(self, db, problems):
        names = None
        for owner, digest, mime, stamp, data in db.execute("""
                SELECT m.record_id,m.digest,m.mime,r.created_at,m.content FROM mv_media m
                JOIN mv_records r ON r.id=m.record_id WHERE m.mime LIKE 'image/%'
                AND NOT EXISTS(SELECT 1 FROM picture_sources WHERE source='/api/mv/records/'||m.record_id||'/media/'||m.digest)"""):
            key = f"/api/mv/records/{owner}/media/{digest}"
            if names is None:
                names = snapshot_image_names(db)
            try:
                if hashlib.sha256(data).hexdigest() != digest:
                    raise ValueError("图片指纹不匹配")
                name = names.get(key, "参考图 " + digest[:8])
                self.add(db, key, owner, "旧版 MV", name, mime, data, stamp)
            except ValueError as exc:
                problems.append(f"{key} · {exc}")

    def _sync_story_assets(self, db, problems):
        for row in db.execute("""SELECT payload FROM records WHERE kind='asset'
                AND NOT EXISTS(SELECT 1 FROM picture_sources WHERE source=records.id)"""):
            r=json.loads(row[0])
            try:
                self.add(db,r["id"],r["parent_id"],"故事制作",r["name"],"image/png",
                         self.store.resolve(r["path"]).read_bytes(),r["created_at"],r["path"])
            except (OSError,ValueError,KeyError) as exc:
                problems.append(f"{r['id']} · {exc}")

    def locations(self,db,aid):
        sources=db.execute("SELECT * FROM picture_sources WHERE picture=?",(aid,)).fetchall()
        keys={r["source"] for r in sources}|{aid}
        refs=[]
        for f in self.folder.parent.glob("*/project.json"):
            p=read_json(f)
            positions = {}
            for s in p["slots"]:
                version = s.get("script") or max(1, len(p.get("scripts", [])))
                positions[version] = positions.get(version, 0) + 1
                if (s["asset"] or {}).get("id") in keys:
                    refs.append(f"{p['name']} · 第 {version} 稿 · 参考图 {positions[version]}")
            for n,b in enumerate(p["boards"],1):
                if any(r["asset"]["id"] in keys for r in b["refs"]):
                    refs.append(f"{p['name']} · {cut_label(p, n)}")
                for i,c in enumerate(b["clips"],1):
                    if ((c.get("opening_frame") or {}).get("asset") or {}).get("id") in keys:
                        refs.append(f"{p['name']} · {cut_label(p, n)} · 镜 {i:02d} 首帧")
        def mentions(value):
            if isinstance(value, str):
                return value in keys
            if isinstance(value,dict):
                return any(mentions(v) for v in value.values())
            return isinstance(value,list) and any(mentions(v) for v in value)
        for r in db.execute("SELECT name,number,snapshot FROM mv_versions JOIN mv_records ON record_id=id"):
            if mentions(json.loads(r[2])):
                refs.append(f"{r[0]} · MV V{r[1]}")
        titles={r[0]:r[1] or r[0] for r in db.execute("SELECT id,json_extract(payload,'$.result.title') FROM records WHERE kind='story'")}
        for r in db.execute("SELECT id,kind,payload,parent_id FROM records WHERE kind IN ('asset','story','scene_group','storyboard')"):
            record=json.loads(r["payload"])
            if mentions(record):
                title=titles.get(r["parent_id"],titles.get(r["id"],r["id"]))
                label={"asset":"候选图","story":"已选素材","scene_group":"场景候选组","storyboard":"故事分镜"}[r["kind"]]
                suffix=record.get("name") or record.get("version_number","")
                refs.append(f"{title} · {label} {suffix}".strip())
        for r in db.execute("SELECT id,request FROM jobs WHERE kind='video_generation'"):
            if mentions(json.loads(r[1])):
                refs.append(f"视频任务 · {r[0]}")
        return refs


# Pictures an MV shooting record saved as inputs (see Store.save_mv_media).
SHOOTING_KIND = "MV 制作 v2"


def register(app, store, config):
    cat=Catalog(store)
    api=APIRouter(prefix="/api/catalog",tags=["资产库"])
    @api.get("")
    def listing(q:str="", project:str="", kind:str="", page:int=Query(1,ge=1), shooting:bool=True):
        issues=cat.sync()
        with store.connect() as db:
            labels={r[0]:r[1] for r in db.execute("SELECT id,name FROM mv_records")}
            labels.update({r[0]:json.loads(r[1]).get("result",{}).get("title") or r[0] for r in db.execute("SELECT id,payload FROM records WHERE kind='story'")})
            for f in cat.folder.parent.glob("*/project.json"):
                p=read_json(f); labels[p["id"]]=p["name"]
            sources=db.execute("SELECT s.* FROM picture_sources s JOIN pictures p ON s.picture=p.id WHERE deleted=0").fetchall()
            def fallback_label(proj):
                if proj == "upload":
                    return "手动上传"
                raw = proj.removeprefix("mv2_")
                if len(raw) >= 16 and all(c in "0123456789abcdef" for c in raw.lower()):
                    return f"已删除项目（{raw[:6]}）"
                return proj
            projects={s["project"]:labels.get(s["project"], fallback_label(s["project"])) for s in sources}
            kinds=sorted({s["kind"] for s in sources})
            where=""" WHERE p.deleted=0 AND instr(lower(p.name),lower(?)) AND EXISTS(
                SELECT 1 FROM picture_sources s WHERE s.picture=p.id AND (?='' OR s.project=?) AND (?='' OR s.kind=?)
                AND (? OR s.kind<>?))"""
            # shooting=false leaves out pictures that only came in as shooting inputs (frames cut from
            # takes, frames uploaded in the generate dialog); kind still picks them when asked for.
            args=(q,project,project,kind,kind,shooting or kind==SHOOTING_KIND,SHOOTING_KIND)
            total=db.execute("SELECT count(*) FROM pictures p"+where,args).fetchone()[0]
            pages=max(1,(total+23)//24);page=min(page,pages)
            items=[]
            for r in db.execute("SELECT p.* FROM pictures p"+where+" ORDER BY created DESC,id LIMIT 24 OFFSET ?",(*args,(page-1)*24)):
                item=dict(r)
                try: cat.bytes(db,r["id"]);item["missing"]=False
                except (KeyError,ValueError): item["missing"]=True
                item["origins"]=sorted({projects[s["project"]] for s in sources if s["picture"]==r["id"]})
                items.append(item)
            return dict(items=items,total=total,page=page,pages=pages,projects=projects,kinds=kinds,issues=issues)
    @api.post("")
    def upload(body:Upload):
        if len(body.data)>current_config(config.path).app.max_model_file_mb*1024**2*4/3+100:
            raise ValueError("图片超过大小限制")
        mime,data=uploaded_frame(body.data)
        if not body.name.strip(): raise ValueError("请填写图片名称")
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            aid=cat.add(db,uuid4().hex,"资产库","上传",body.name.strip(),mime,data,now())
        return {"id":aid}
    @api.get("/{aid}")
    def details(aid:UUID):
        with store.connect() as db:
            row=db.execute("SELECT * FROM pictures WHERE id=? AND deleted=0",(aid.hex,)).fetchone()
            if not row: raise KeyError("缺失资产")
            try: cat.bytes(db,aid.hex);missing=False
            except ValueError: missing=True
            origins=[]
            for source in db.execute("SELECT source,project,kind FROM picture_sources WHERE picture=?",(aid.hex,)):
                origin=dict(source)
                if len(source["source"])==32:
                    meta=cat.folder/(source["source"]+".json")
                    if meta.is_file():
                        m=read_json(meta); origin.update(instruction=m.get("instruction"),script=m.get("script"))
                origins.append(origin)
            return {**dict(row),"missing":missing,"locations":cat.locations(db,aid.hex),"sources":origins}
    @api.get("/{aid}/image")
    def image(aid:UUID,download:bool=False):
        with store.connect() as db: meta,data=cat.bytes(db,aid.hex)
        headers={"Cache-Control":"no-store"}
        if download:
            from urllib.parse import quote
            headers["Content-Disposition"]="attachment; filename*=UTF-8''"+quote(meta["name"],safe="")
        return Response(data,media_type=meta["mime"],headers=headers)
    @api.get("/{aid}/thumbnail")
    def thumbnail(aid:UUID):
        with store.connect() as db:
            _,data=cat.bytes(db,aid.hex)
        with Image.open(io.BytesIO(data)) as im:
            im.thumbnail((384,256))
            stream=io.BytesIO()
            im.convert("RGB").save(stream,"JPEG",quality=82)
        return Response(stream.getvalue(),media_type="image/jpeg",headers={"Cache-Control":"no-store"})

    @api.patch("/{aid}")
    def rename(aid:UUID,body:Title):
        if not body.name.strip(): raise ValueError("请填写图片名称")
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE");cat.bytes(db,aid.hex)
            db.execute("UPDATE pictures SET name=? WHERE id=?",(body.name.strip(),aid.hex))
        return {"id":aid.hex}
    @api.post("/stories/{story_id}/{index}")
    def attach_story(story_id:str,index:int,images:list[UUID]):
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            story=store.get(story_id,"story")
            definitions=story["result"]["assets"]
            if not 0 <= index < len(definitions):
                raise ValueError("故事资产不存在")
            scene=definitions[index]["kind"]=="scene"
            count=max(1,len(story.get("scene_views",{}).get(str(index),[]))) if scene else 1
            if len(images)!=count:
                raise ValueError(f"请依次选择 {count} 张参考图")
            validated=[cat.bytes(db,aid.hex) for aid in images]
            chosen=[]
            for view, aid in enumerate(images):
                row,data=validated[view]
                key="asset_"+uuid4().hex
                # Story workers expect PNG input, including for uploaded JPEGs.
                path=store.root/"jobs"/key/"asset.png"
                path.parent.mkdir(parents=True)
                with Image.open(io.BytesIO(data)) as im:
                    im.save(path,format="PNG")
                record=dict(id=key,kind="asset",name=row["name"],parent_id=story_id,job_id=None,
                            asset_index=index,view_index=view,created_at=now(),path=store.relative(path),
                            file_digest=hashlib.sha256(path.read_bytes()).hexdigest())
                db.execute("INSERT INTO records VALUES(?,?,?,?,?)",
                           (key,"asset",story_id,record["created_at"],json.dumps(record)))
                db.execute("INSERT INTO picture_sources VALUES(?,?,?,?,?)",
                           (key,aid.hex,story_id,"故事制作",record["path"]))
                chosen.append(key)
            if scene:
                group=store._new_scene_group(db,story,index,chosen,count,now())
                field=f'$.selected_scene_groups."{index}"'
                value=group
            else:
                field=f'$.selected_images."{index}"'
                value=chosen[0]
            db.execute("UPDATE records SET payload=json_set(payload,?,?) WHERE id=?",(field,value,story_id))
        return {"selected":chosen}

    @api.delete("/{aid}")
    def delete(aid:UUID):
        cat.sync()
        with store.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row=db.execute("SELECT * FROM pictures WHERE id=?",(aid.hex,)).fetchone()
            if not row: raise KeyError("缺失资产")
            if row["deleted"]:
                return {"deleted":True}
            files={cat.folder/aid.hex,store.root/"mv-reference-cache"/"jpeg92-v1"/row["digest"]}
            for s in db.execute("SELECT * FROM picture_sources WHERE picture=?",(aid.hex,)):
                if s["source"].startswith("/api/mv/records/"):
                    _,_,_,_,owner,_,media_key=s["source"].split("/")
                    db.execute("DELETE FROM mv_media WHERE record_id=? AND digest=?",(owner,media_key))
                if s["path"]:
                    original=store.resolve(s["path"])
                    if original.is_relative_to(cat.folder) or original.is_relative_to(store.root/"jobs"):
                        files.add(original)
            db.execute("UPDATE pictures SET deleted=1 WHERE id=?",(aid.hex,))
            for f in files: f.unlink(missing_ok=True)
        return {"deleted":True}
    app.include_router(api)
    return cat
