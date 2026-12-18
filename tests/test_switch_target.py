#!/usr/bin/env python3
"""switch autodetect (oz dec 13 2026): deploy target must match the
mode canonical is switched to; wrong target offers/refuses."""
import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "deploy", Path(__file__).resolve().parent.parent
    / "driver" / "deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)

REG = {"ransom": {"service": {"remote_dir": "/srv/ransom"}},
       "ransom-preview": {}, "hub": {},
       "renoise-tracker": {"switch_slug": "trackist"},
       "player": {"switch_slug": "tunes"}}


def check(project, channel, mode):
    return deploy.switch_target_check(
        project, channel, REG, fetch=lambda slug: mode)


class TestSwitchTarget(unittest.TestCase):
    def test_target_env(self):
        self.assertEqual(deploy.deploy_target_env("ransom", "service"),
                         "prod")
        self.assertEqual(
            deploy.deploy_target_env("ransom-preview", "service"),
            "preview")
        self.assertEqual(deploy.deploy_target_env("hub", "preview"),
                         "preview")
        # retired prod channel still maps to prod env if it
        # ever reaches here; main hard-refuses it first
        self.assertEqual(deploy.deploy_target_env("hub", "prod"),
                         "prod")

    def test_preview_sibling_maps_to_canonical_slug(self):
        self.assertEqual(deploy.switch_slug_for("ransom-preview", REG),
                         "ransom")
        self.assertEqual(deploy.switch_slug_for("hub", REG), "hub")

    def test_prod_deploy_while_switch_preview_is_wrong(self):
        c = check("ransom", "service", "preview")
        self.assertFalse(c["match"])
        self.assertEqual(c["suggestion"], ("ransom-preview", "service"))

    def test_preview_deploy_while_switch_preview_matches(self):
        self.assertTrue(check("ransom-preview", "service",
                              "preview")["match"])

    def test_preview_deploy_while_switch_prod_is_wrong(self):
        c = check("ransom-preview", "service", "prod")
        self.assertFalse(c["match"])
        self.assertEqual(c["suggestion"], ("ransom", "service"))

    def test_no_sibling_suggests_preview_channel(self):
        c = check("hub", "service", "preview")
        self.assertEqual(c["suggestion"], ("hub", "preview"))

    def test_switch_prod_no_service_spec_suggests_nothing(self):
        # canonical prod env + no service spec: no driver
        # channel ships canonical (ingest bundle does); the
        # retired vercel prod channel is never suggested
        c = check("player", "preview", "prod")
        self.assertFalse(c["match"])
        self.assertIsNone(c["suggestion"])

    def test_manifest_switch_slug_overrides_project_name(self):
        # registry name != switch slug (renoise-tracker/trackist,
        # player/tunes): checking the project name asks the switch
        # api about a slug that isn't the canonical switch, so
        # wrong-target protection silently checks the wrong thing
        # and deploys needed --force-target (dec 13 batch).
        self.assertEqual(
            deploy.switch_slug_for("renoise-tracker", REG), "trackist")
        self.assertEqual(deploy.switch_slug_for("player", REG), "tunes")

    def test_suggestion_uses_project_name_not_switch_slug(self):
        c = deploy.switch_target_check(
            "renoise-tracker", "service", REG, fetch=lambda slug: "preview")
        self.assertEqual(c["switch_slug"], "trackist")
        self.assertFalse(c["match"])
        self.assertEqual(c["suggestion"], ("renoise-tracker", "preview"))
        c = deploy.switch_target_check(
            "player", "preview", REG, fetch=lambda slug: "prod")
        self.assertIsNone(c["suggestion"])

    def test_unreachable_switch_fails_open(self):
        c = check("ransom", "service", None)
        self.assertIsNone(c["match"])
        self.assertIsNone(c["suggestion"])


if __name__ == "__main__":
    unittest.main()
