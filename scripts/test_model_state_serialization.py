import unittest

from model_state_serialization import serialize_state_value


class ModelStateSerializationTests(unittest.TestCase):
    def test_scalar_strings_are_stored_without_json_quotes(self):
        self.assertEqual(serialize_state_value("m-football 2.0.0"), "m-football 2.0.0")
        self.assertEqual(serialize_state_value("completed"), "completed")

    def test_structured_values_remain_json(self):
        self.assertEqual(serialize_state_value({"sampleCount": 23112}), '{"sampleCount":23112}')
        self.assertEqual(serialize_state_value([0.1, 0.2]), "[0.1,0.2]")


if __name__ == "__main__":
    unittest.main()
