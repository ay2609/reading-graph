-- A miniature, invented curriculum. Load after schema.sql and migration 002.
PRAGMA user_version=2;
INSERT INTO items (id,slug,title,year,diff_conceptual,teachability,rank_conceptual,rank_teachability,llm_summary) VALUES
 (1,'demo-foundations','Drawing a grid',2020,1,5,0.1,0.9,'Represent a location as a pair of numbers.'),
 (2,'demo-paths','Walking on a grid',2021,2,4,0.3,0.8,'Use a grid to describe a path.'),
 (3,'demo-distance','Measuring a path',2022,3,4,0.5,0.7,'Add segment lengths.'),
 (4,'demo-alternate','Grids on paper',2023,1,5,0.2,0.8,'Draw a grid with a ruler.');
INSERT INTO concepts (id,name,canonical_id) VALUES (1,'grid',NULL),(2,'path',NULL),(3,'distance',NULL),(4,'ruler',NULL),(5,'measuring stick',4);
INSERT INTO item_concepts(item_id,concept_id,role,salience) VALUES
 (1,1,'introduces',1),(1,4,'uses',0.5),(2,1,'assumes',1),(2,2,'introduces',1),
 (3,2,'assumes',1),(3,3,'introduces',1),(4,1,'introduces',1);
INSERT INTO item_edges VALUES(1,2,'prereq',0.9),(2,3,'prereq',0.8);
INSERT INTO concept_prereq_final VALUES(1,2,0.58,'roles',1),(2,3,0.92,'roles',0);
INSERT INTO independent_reviews(kind,a_id,b_id,stratum,pipeline,verdict,note,model) VALUES
 ('prereq',1,2,'prereq-flagged',1,0,'Consider the order','synthetic'),
 ('merge',4,5,'merge-same',1,0,'Check the alias','synthetic');
