from pathlib import Path
import sqlite3
import unittest
from pipeline.graph import item_graph, concept_graph, concept_id

class Demo(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        root = Path(__file__).resolve().parents[1]
        for p in ("schema.sql","migrations/002_gold_and_reviews.sql","tests/demo.sql"):
            self.db.executescript((root / p).read_text())

    def test_concepts(self):
        self.assertEqual(concept_id(self.db, "measuring stick"), 4)
        self.assertEqual(set(concept_graph(self.db).edges), {(1,2),(2,3)})

    def test_cycle(self):
        self.db.execute("INSERT INTO item_edges VALUES(3,1,'prereq',0.4)")
        self.assertEqual(set(item_graph(self.db).edges), {(1,2),(2,3)})

    def test_integrity(self):
        self.assertEqual(list(self.db.execute("PRAGMA foreign_key_check")), [])
