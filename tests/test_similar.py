# SPDX-License-Identifier: LicenseRef-MITNC-1.0
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from PIL import Image, ImageDraw

from local_video.desktop_service import DesktopService


class SimilarTest(unittest.TestCase):
    def test_manual_review_only(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            app = DesktopService(root/'data',root/'home')
            try:
                library = app._libraries.get()['id']
                original = Image.new('RGB',(480,320),'white')
                draw = ImageDraw.Draw(original)
                draw.ellipse((24,12,280,240),fill='red')
                draw.rectangle((270,80,430,280),fill='navy')
                other = Image.new('RGB',original.size,'green')
                adjacent = Image.new('RGB',original.size,'white')
                ImageDraw.Draw(adjacent).line((0,0,480,320),fill='black',width=25)
                copies = [original,original.resize((240,160)),original.crop((2,2,478,318)),
                          original.copy(),other,adjacent,original.copy()]
                ImageDraw.Draw(copies[3]).ellipse((10,20,30,40),fill='blue')
                files = []
                for i,image in enumerate(copies):
                    path = root/f'{i}.jpg'
                    image.save(path,quality=40 if i==6 else 90)
                    data = path.read_bytes()
                    files.append((path,data))
                    app._local.collection.add(dict(kind='image',title=str(i),extension='jpg',bytes=len(data),pages=[]),
                        sha256(data).hexdigest(),path,root,library,False)
                result = app.call('similar_scan',dict(library_id=library))
                self.assertTrue(result['ok'],result)
                pairs = result['data']['pairs']
                names = {tuple(sorted([a['title'],b['title']])) for a,b in pairs}
                for i in ('1','2','3','6'):
                    self.assertIn(('0',i),names)
                self.assertFalse(any('4' in pair or '5' in pair for pair in names))
                a,b = pairs[0]
                action = dict(library_id=library,left=a['id'],right=b['id'],choice='versions')
                self.assertTrue(app.call('similar_mark',action)['ok'])
                self.assertFalse(app.call('similar_mark',dict(action,choice='delete'))['ok'])
                self.assertNotIn(pairs[0],app.call('similar_scan',dict(library_id=library))['data']['pairs'])
                self.assertTrue(app.call('similar_mark',dict(action,choice='undo'))['ok'])
                for path,data in files:
                    self.assertEqual(data,path.read_bytes())
            finally:
                app._close()
