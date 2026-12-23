#!/usr/bin/env python3
"""
Builds and Apple-signs Vantage-Health-Sync.shortcut (AEA1) for iPhone Apple Health Auto-Sync.
Queries today's Apple Health metrics via native Find Health Samples + Calculate Statistics
and POSTs them to <VANTAGE_PUBLIC_URL>/api/v1/connectors/apple-health/shortcut.
"""
import os
import plistlib
import subprocess
import tempfile
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = REPO_ROOT / "apps" / "health-web" / "public" / "Vantage-Health-Sync.shortcut"
PUBLIC_URL = os.environ.get("VANTAGE_PUBLIC_URL", "https://vantage.example.com").rstrip("/")
ENDPOINT = f"{PUBLIC_URL}/api/v1/connectors/apple-health/shortcut"


def var_ref(action_uuid: str, output_name: str) -> dict:
    return {
        "Value": {
            "attachmentsByRange": {
                "{0, 1}": {
                    "OutputName": output_name,
                    "OutputUUID": action_uuid,
                    "Type": "ActionOutput",
                }
            },
            "string": "\ufffc",
        },
        "WFSerializationType": "WFTextTokenString",
    }


def bearer_header(token_uuid: str) -> dict:
    return {
        "Value": {
            "attachmentsByRange": {
                "{7, 1}": {
                    "OutputName": "Token",
                    "OutputUUID": token_uuid,
                    "Type": "ActionOutput",
                }
            },
            "string": "Bearer \ufffc",
        },
        "WFSerializationType": "WFTextTokenString",
    }


def dict_text_field(key: str, val_token: dict) -> dict:
    return {
        "WFItemType": 0,
        "WFKey": {"Value": {"string": key}, "WFSerializationType": "WFTextTokenString"},
        "WFValue": val_token,
    }


def dict_literal(key: str, val: str) -> dict:
    return {
        "WFItemType": 0,
        "WFKey": {"Value": {"string": key}, "WFSerializationType": "WFTextTokenString"},
        "WFValue": {"Value": {"string": val}, "WFSerializationType": "WFTextTokenString"},
    }


def health_find_and_stat(actions: list, sample_type: str, unit_str: str, stat_op: str, label: str) -> tuple[str, str]:
    find_uuid = str(uuid.uuid4()).upper()
    stat_uuid = str(uuid.uuid4()).upper()

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.filter.health.quantity",
            "WFWorkflowActionParameters": {
                "UUID": find_uuid,
                "CustomOutputName": f"{label} Samples",
                "WFHKSampleFilteringUnit": unit_str,
                "WFHKSampleFilteringGroupBy": "Day",
                "WFHKSampleFilteringFillMissing": False,
                "WFContentItemFilter": {
                    "WFSerializationType": "WFContentPredicateTableTemplate",
                    "Value": {
                        "WFActionParameterFilterPrefix": 1,
                        "WFContentPredicateBoundedDate": False,
                        "WFActionParameterFilterTemplates": [
                            {
                                "Operator": 4,
                                "Property": "Type",
                                "Removable": False,
                                "Values": {"Enumeration": sample_type},
                            },
                            {
                                "Operator": 1002,
                                "Property": "Start Date",
                                "Removable": True,
                                "Values": {},
                            },
                        ],
                    },
                },
            },
        }
    )

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.statistics",
            "WFWorkflowActionParameters": {
                "UUID": stat_uuid,
                "CustomOutputName": label,
                "WFStatisticsOperation": stat_op,
                "Input": {
                    "Value": {
                        "OutputName": f"{label} Samples",
                        "OutputUUID": find_uuid,
                        "Type": "ActionOutput",
                    },
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )
    return stat_uuid, label


def build_shortcut() -> dict:
    actions: list[dict] = []

    # 0. Setup question: Vantage Bearer Token
    token_uuid = str(uuid.uuid4()).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.gettext",
            "WFWorkflowActionParameters": {
                "UUID": token_uuid,
                "CustomOutputName": "Token",
                "WFTextActionText": "",
            },
        }
    )

    # 1. Current Date -> YYYY-MM-DD and HH:mm
    now_uuid = str(uuid.uuid4()).upper()
    date_uuid = str(uuid.uuid4()).upper()
    time_uuid = str(uuid.uuid4()).upper()

    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.date",
            "WFWorkflowActionParameters": {
                "UUID": now_uuid,
                "CustomOutputName": "Now",
                "WFDateActionMode": "Current Date",
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.format.date",
            "WFWorkflowActionParameters": {
                "UUID": date_uuid,
                "CustomOutputName": "TodayDate",
                "WFDateFormatStyle": "Custom",
                "WFDateFormat": "yyyy-MM-dd",
                "WFDate": {
                    "Value": {"OutputName": "Now", "OutputUUID": now_uuid, "Type": "ActionOutput"},
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.format.date",
            "WFWorkflowActionParameters": {
                "UUID": time_uuid,
                "CustomOutputName": "NowTime",
                "WFDateFormatStyle": "Custom",
                "WFDateFormat": "HH:mm",
                "WFDate": {
                    "Value": {"OutputName": "Now", "OutputUUID": now_uuid, "Type": "ActionOutput"},
                    "WFSerializationType": "WFTextTokenAttachment",
                },
            },
        }
    )

    # 2. Query today's Apple Health metrics
    metric_specs = [
        ("active_energy_burned", "Active Energy", "kcal", "Sum", "Active Energy"),
        ("basal_energy_burned", "Resting Energy", "kcal", "Sum", "Resting Energy"),
        ("step_count", "Steps", "count", "Sum", "Steps"),
        ("resting_heart_rate", "Resting Heart Rate", "count/min", "Average", "Resting HR"),
        ("hydration_ml", "Water", "mL", "Sum", "Water"),
        ("workout_minutes", "Exercise Minutes", "min", "Sum", "Exercise Min"),
    ]
    metric_items = []
    for key, hk_type, unit_str, stat_op, label in metric_specs:
        stat_uuid, out_name = health_find_and_stat(actions, hk_type, unit_str, stat_op, label)
        metric_items.append(dict_text_field(key, var_ref(stat_uuid, out_name)))

    # 3. POST flat JSON payload to Vantage Apple Health Shortcut endpoint
    post_uuid = str(uuid.uuid4()).upper()
    actions.append(
        {
            "WFWorkflowActionIdentifier": "is.workflow.actions.downloadurl",
            "WFWorkflowActionParameters": {
                "UUID": post_uuid,
                "CustomOutputName": "SyncResponse",
                "WFURL": ENDPOINT,
                "WFHTTPMethod": "POST",
                "WFHTTPBodyType": "JSON",
                "ShowHeaders": True,
                "WFHTTPHeaders": {
                    "Value": {
                        "WFDictionaryFieldValueItems": [
                            dict_text_field("Authorization", bearer_header(token_uuid)),
                            dict_literal("Content-Type", "application/json"),
                        ]
                    },
                    "WFSerializationType": "WFDictionaryFieldValue",
                },
                "WFJSONValues": {
                    "Value": {
                        "WFDictionaryFieldValueItems": [
                            dict_text_field("onDate", var_ref(date_uuid, "TodayDate")),
                            dict_text_field("atTime", var_ref(time_uuid, "NowTime")),
                            dict_literal("timeZone", "Asia/Kolkata"),
                            {
                                "WFItemType": 1,
                                "WFKey": {"Value": {"string": "metrics"}, "WFSerializationType": "WFTextTokenString"},
                                "WFValue": {
                                    "Value": {"WFDictionaryFieldValueItems": metric_items},
                                    "WFSerializationType": "WFDictionaryFieldValue",
                                },
                            },
                        ]
                    },
                    "WFSerializationType": "WFDictionaryFieldValue",
                },
            },
        }
    )

    return {
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowMinimumClientVersionString": "900",
        "WFWorkflowClientVersion": "2605.0.5",
        "WFWorkflowIcon": {
            "WFWorkflowIconStartColor": 4282601983,  # Coral/Rose health accent
            "WFWorkflowIconGlyphNumber": 59771,      # Heart icon
        },
        "WFWorkflowImportQuestions": [
            {
                "ActionIndex": 0,
                "Category": "Parameter",
                "DefaultValue": "",
                "ParameterKey": "WFTextActionText",
                "Text": "Paste your Vantage Apple Health Sync token (already copied to clipboard):",
            }
        ],
        "WFWorkflowInputContentItemClasses": [],
        "WFWorkflowOutputContentItemClasses": [],
        "WFWorkflowTypes": ["WatchKit"],
        "WFWorkflowHasShortcutInputVariables": False,
        "WFWorkflowActions": actions,
    }


def main() -> None:
    wf = build_shortcut()
    with tempfile.TemporaryDirectory() as td:
        unsigned = Path(td) / "Vantage-Health-Sync-unsigned.shortcut"
        unsigned.write_bytes(plistlib.dumps(wf, fmt=plistlib.FMT_BINARY))
        subprocess.run(
            ["/usr/bin/shortcuts", "sign", "--mode", "anyone", "--input", str(unsigned), "--output", str(OUT_PATH)],
            check=True,
        )
    data = OUT_PATH.read_bytes()
    assert data[:4] == b"AEA1", f"Unexpected header: {data[:4]!r}"
    print(f"Built & Apple-signed {OUT_PATH.name}: {len(data)} bytes (magic={data[:4].decode()})")


if __name__ == "__main__":
    main()
